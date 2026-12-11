import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { Transform, type Readable } from "node:stream";
import * as zlib from "node:zlib";

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_FETCH_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_REDIRECTS = 5;

const ALLOWED_EXACT_CONTENT_TYPES = new Set([
  "text/html",
  "text/plain",
  "text/markdown",
  "text/xml",
  "application/json",
  "application/xml",
  "application/xhtml+xml",
]);

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /**
   * Internal-only test hook for local unit-test HTTP servers.
   * Never exposed through MCP tool schemas.
   */
  allowPrivateForTests?: boolean;
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  bytes: number;
  redirects: number;
}

function isBlockedIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function parseIpv6Groups(rawIp: string): number[] | null {
  const zoneIdx = rawIp.indexOf("%");
  const ip = zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp;
  const halves = ip.split("::");
  if (halves.length > 2) {
    return null;
  }

  const expandHalf = (half: string): number[] | null => {
    if (!half) {
      return [];
    }
    const tokens = half.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) {
          return null;
        }
        const v4 = parseIpv4Octets(tok);
        if (!v4) {
          return null;
        }
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) {
          return null;
        }
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = expandHalf(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = expandHalf(halves[0]);
  const right = expandHalf(halves[1]);
  if (!left || !right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

/**
 * Determine whether an IPv4 or IPv6 address points to loopback, private, link-local,
 * unspecified, multicast, or reserved network space.
 */
export function isBlockedAddress(rawAddress: string): boolean {
  let clean = rawAddress.trim();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx >= 0) {
    clean = clean.slice(0, zoneIdx);
  }

  const version = net.isIP(clean);
  if (version === 4) {
    const octets = parseIpv4Octets(clean);
    return octets ? isBlockedIpv4Octets(octets) : true;
  }

  if (version === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) {
      return true;
    }

    const allZero = g.every((part) => part === 0);
    if (allZero) {
      return true; // :: unspecified
    }

    const isLoopback =
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 1;
    if (isLoopback) {
      return true; // ::1
    }

    if ((g[0] & 0xfe00) === 0xfc00) {
      return true; // fc00::/7 unique local
    }
    if ((g[0] & 0xffc0) === 0xfe80) {
      return true; // fe80::/10 link-local
    }
    if ((g[0] & 0xff00) === 0xff00) {
      return true; // ff00::/8 multicast
    }

    // ::ffff:0:0/96 IPv4-mapped or ::0:0/96 IPv4-compatible
    const prefixZero =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (prefixZero && (g[5] === 0xffff || g[5] === 0)) {
      return isBlockedIpv4Octets(groupsToIpv4(g[6], g[7]));
    }

    // 64:ff9b::/96 NAT64 well-known prefix
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0
    ) {
      return isBlockedIpv4Octets(groupsToIpv4(g[6], g[7]));
    }

    // 2002::/16 6to4 embeds IPv4 in groups 1 and 2
    if (g[0] === 0x2002) {
      return isBlockedIpv4Octets(groupsToIpv4(g[1], g[2]));
    }

    return false;
  }

  return true;
}

function normalizeHostname(hostname: string): string {
  let clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  return clean;
}

function isBlockedHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "localhost.localdomain"
  );
}

async function assertUrlSafe(
  rawUrl: string,
  allowPrivateForTests: boolean,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(
      `Blocked URL scheme "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(
      "URLs containing embedded userinfo credentials are not allowed.",
    );
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new Error(`Missing hostname in URL: "${rawUrl}"`);
  }

  if (allowPrivateForTests) {
    return parsed;
  }

  if (isBlockedHostname(host)) {
    throw new SsrfBlockedError(`Blocked loopback/local hostname: "${host}"`);
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedAddress(host)) {
      throw new SsrfBlockedError(
        `Blocked private/loopback/reserved IP address: ${host}`,
      );
    }
    return parsed;
  }

  const records = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${host}"`);
  }
  for (const record of records) {
    if (isBlockedAddress(record.address)) {
      throw new SsrfBlockedError(
        `Blocked hostname "${host}" resolving to private/reserved IP ${record.address}`,
      );
    }
  }

  return parsed;
}

function createSafeLookup(allowPrivateForTests: boolean): net.LookupFunction {
  return (hostname, options, callback) => {
    const cleanHost = normalizeHostname(hostname);
    if (!allowPrivateForTests && isBlockedHostname(cleanHost)) {
      callback(
        new SsrfBlockedError(`Blocked loopback/local hostname: "${cleanHost}"`),
        "",
        4,
      );
      return;
    }

    dns.lookup(hostname, options, (err, address, family) => {
      if (err) {
        callback(err, "", 4);
        return;
      }

      if (!allowPrivateForTests) {
        if (Array.isArray(address)) {
          for (const item of address) {
            if (isBlockedAddress(item.address)) {
              callback(
                new SsrfBlockedError(
                  `Blocked connection to private/reserved IP ${item.address}`,
                ),
                "",
                4,
              );
              return;
            }
          }
        } else if (typeof address === "string" && isBlockedAddress(address)) {
          callback(
            new SsrfBlockedError(
              `Blocked connection to private/reserved IP ${address}`,
            ),
            "",
            4,
          );
          return;
        }
      }

      callback(null, address as string, family);
    });
  };
}

function isAllowedContentType(rawHeader: string | undefined): {
  allowed: boolean;
  mime: string;
  charset: string;
  hasExplicitType: boolean;
} {
  if (!rawHeader || rawHeader.trim().length === 0) {
    return {
      allowed: true,
      mime: "",
      charset: "utf-8",
      hasExplicitType: false,
    };
  }

  const segments = rawHeader.split(";");
  const mime = segments[0].trim().toLowerCase();
  let charset = "utf-8";
  for (let i = 1; i < segments.length; i++) {
    const match = segments[i].trim().match(/^charset\s*=\s*["']?([^"'\s;]+)["']?$/i);
    if (match) {
      charset = match[1].toLowerCase();
      break;
    }
  }

  if (ALLOWED_EXACT_CONTENT_TYPES.has(mime)) {
    return { allowed: true, mime, charset, hasExplicitType: true };
  }

  if (
    (mime.startsWith("application/") || mime.startsWith("text/")) &&
    (mime.endsWith("+json") || mime.endsWith("+xml"))
  ) {
    return { allowed: true, mime, charset, hasExplicitType: true };
  }

  return { allowed: false, mime, charset, hasExplicitType: true };
}

function decodeBody(buffer: Buffer, charset: string): string {
  try {
    const decoder = new TextDecoder(charset, { fatal: false });
    return decoder.decode(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

function createDecompressionStream(encodingHeader: string | undefined): Transform | null {
  const encoding = (encodingHeader ?? "").trim().toLowerCase();
  if (!encoding || encoding === "identity") {
    return null;
  }
  if (encoding === "gzip" || encoding === "x-gzip") {
    return zlib.createGunzip();
  }
  if (encoding === "deflate") {
    return zlib.createInflate();
  }
  if (encoding === "br") {
    return zlib.createBrotliDecompress();
  }
  return null;
}

async function singleRequest(
  targetUrl: URL,
  remainingMs: number,
  maxBytes: number,
  allowPrivateForTests: boolean,
): Promise<
  | { kind: "redirect"; location: string }
  | { kind: "ok"; status: number; contentType: string; body: string; bytes: number }
> {
  if (remainingMs <= 0) {
    throw new Error(`Request timed out after exceeding deadline (${targetUrl.href})`);
  }

  const isHttps = targetUrl.protocol === "https:";
  const mod = isHttps ? https : http;
  const safeLookup = createSafeLookup(allowPrivateForTests);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const req = mod.request(
      targetUrl,
      {
        method: "GET",
        lookup: safeLookup,
        headers: {
          "User-Agent": "token-diet-mcp/1.0 (+https://github.com/massabtw/token-diet-mcp)",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,text/markdown;q=0.9,text/plain;q=0.8,*/*;q=0.1",
          "Accept-Encoding": "gzip, deflate, br",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;

        if (REDIRECT_STATUS_CODES.has(status)) {
          const location = res.headers.location;
          res.resume();
          if (!location || typeof location !== "string") {
            finishErr(new Error(`HTTP ${status} redirect missing Location header`));
            return;
          }
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ kind: "redirect", location });
          }
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          finishErr(
            new Error(
              `HTTP ${status}${res.statusMessage ? ` ${res.statusMessage}` : ""} fetching ${targetUrl.href}`,
            ),
          );
          return;
        }

        const rawContentType =
          typeof res.headers["content-type"] === "string"
            ? res.headers["content-type"]
            : undefined;
        const typeCheck = isAllowedContentType(rawContentType);
        if (!typeCheck.allowed) {
          res.destroy();
          req.destroy();
          finishErr(
            new Error(`Unsupported binary or disallowed Content-Type "${typeCheck.mime}"`),
          );
          return;
        }

        const contentEncoding =
          typeof res.headers["content-encoding"] === "string"
            ? res.headers["content-encoding"]
            : undefined;
        const decompressor = createDecompressionStream(contentEncoding);

        let stream: Readable = res;
        if (decompressor) {
          res.on("error", (err) => {
            decompressor.destroy();
            finishErr(err);
          });
          decompressor.on("error", (err) => {
            res.destroy();
            req.destroy();
            finishErr(new Error(`Failed to decode response body: ${err.message}`));
          });
          res.pipe(decompressor);
          stream = decompressor;
        } else {
          res.on("error", (err) => finishErr(err));
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let checkedFirstChunk = false;

        stream.on("data", (chunk: Buffer) => {
          if (settled) return;
          if (!checkedFirstChunk) {
            checkedFirstChunk = true;
            if (!typeCheck.hasExplicitType) {
              const sample = chunk.subarray(0, 512);
              if (sample.includes(0)) {
                res.destroy();
                decompressor?.destroy();
                req.destroy();
                finishErr(
                  new Error("Binary response detected (NUL bytes without text Content-Type)"),
                );
                return;
              }
            }
          }

          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            res.destroy();
            decompressor?.destroy();
            req.destroy();
            finishErr(
              new Error(
                `Response body exceeded maximum allowed size of ${maxBytes} bytes`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });

        stream.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const merged = Buffer.concat(chunks, totalBytes);
          const body = decodeBody(merged, typeCheck.charset);
          resolve({
            kind: "ok",
            status,
            contentType: typeCheck.mime || "text/plain",
            body,
            bytes: totalBytes,
          });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finishErr(new Error(`Request timed out after ${remainingMs}ms`));
    }, remainingMs);
    timer.unref();

    req.on("error", (err) => {
      finishErr(err);
    });

    req.end();
  });
}

/**
 * Fetch an HTTP/HTTPS document with DNS-validated anti-SSRF guardrails, redirect limits,
 * Content-Type allowlist, timeout, and strict decompressed body size cap.
 */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FETCH_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowPrivateForTests = Boolean(options.allowPrivateForTests);

  const deadline = Date.now() + timeoutMs;
  let currentUrl = rawUrl.trim();
  let redirects = 0;

  while (true) {
    const validatedUrl = await assertUrlSafe(currentUrl, allowPrivateForTests);
    const remainingMs = deadline - Date.now();
    const res = await singleRequest(
      validatedUrl,
      remainingMs,
      maxBytes,
      allowPrivateForTests,
    );

    if (res.kind === "redirect") {
      redirects += 1;
      if (redirects > maxRedirects) {
        throw new Error(`Exceeded maximum redirect limit (${maxRedirects})`);
      }
      currentUrl = new URL(res.location, validatedUrl).toString();
      continue;
    }

    return {
      finalUrl: validatedUrl.toString(),
      status: res.status,
      contentType: res.contentType,
      body: res.body,
      bytes: res.bytes,
      redirects,
    };
  }
}
