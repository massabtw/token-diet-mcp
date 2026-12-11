import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getTokenDietHome } from "../core/fileStore.js";
import { buildStatsPayload } from "./stats.js";

const LOCAL_HOST = "127.0.0.1";
const DEFAULT_PORT = 4747;
const DEFAULT_MAX_PORT_ATTEMPTS = 20;
const SSE_DEBOUNCE_MS = 250;
const SSE_HEARTBEAT_MS = 25_000;

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Token Diet Telemetry</title></head>
<body style="background:#09090b;color:#fafafa;font-family:system-ui,sans-serif;padding:2rem">
<h1>Token Diet Telemetry</h1>
<p>Server online. Dashboard UI loading...</p>
</body>
</html>`;

export interface UiServerOptions {
  port?: number;
  maxPortAttempts?: number;
}

export interface UiServerHandle {
  server: http.Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * Resolve package version from package.json relative to src/ui or dist/ui.
 */
export function getPackageVersion(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, "..", "..", "package.json"),
    path.resolve(selfDir, "..", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
          version?: unknown;
        };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return "1.0.0";
}

function isAllowedLocalHostHeader(
  hostHeader: string | undefined,
  boundPort: number,
): boolean {
  if (!hostHeader) {
    return true;
  }
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${boundPort}` ||
    normalized === `localhost:${boundPort}` ||
    normalized === "127.0.0.1" ||
    normalized === "localhost"
  );
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  headOnly = false,
): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(json);
}

function sendHtml(
  res: http.ServerResponse,
  html: string,
  headOnly = false,
): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:;",
  });
  if (headOnly) {
    res.end();
    return;
  }
  res.end(html);
}

function listenOnPort(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address format"));
        return;
      }
      resolve(addr.port);
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, LOCAL_HOST);
  });
}

/**
 * Start the local 127.0.0.1 telemetry HTTP + SSE server with automatic port fallback.
 */
export async function startUiServer(
  options: UiServerOptions = {},
): Promise<UiServerHandle> {
  const requestedPort = options.port ?? DEFAULT_PORT;
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new Error(`Invalid port number: ${String(requestedPort)}`);
  }

  const maxAttempts =
    requestedPort === 0
      ? 1
      : Math.max(1, options.maxPortAttempts ?? DEFAULT_MAX_PORT_ATTEMPTS);

  const version = getPackageVersion();
  const sseClients = new Set<http.ServerResponse>();
  let boundPort = requestedPort;
  let closed = false;

  const formatSseStatsEvent = (): string => {
    const payload = buildStatsPayload({ version });
    const summary = {
      updatedAt: payload.updatedAt,
      totals: payload.totals,
    };
    return `event: stats\ndata: ${JSON.stringify(summary)}\n\n`;
  };

  const broadcastStats = (): void => {
    if (closed || sseClients.size === 0) {
      return;
    }
    let chunk: string;
    try {
      chunk = formatSseStatsEvent();
    } catch {
      return;
    }
    for (const client of Array.from(sseClients)) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const server = http.createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    if (!isAllowedLocalHostHeader(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: "Forbidden host header" });
      return;
    }

    const headOnly = method === "HEAD";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://${LOCAL_HOST}:${boundPort}`);
    } catch {
      sendJson(res, 400, { error: "Bad Request" }, headOnly);
      return;
    }

    const pathname = parsedUrl.pathname;

    if (pathname === "/") {
      sendHtml(res, PLACEHOLDER_HTML, headOnly);
      return;
    }

    if (pathname === "/api/health") {
      sendJson(res, 200, { status: "ok", version }, headOnly);
      return;
    }

    if (pathname === "/api/stats") {
      const project = parsedUrl.searchParams.get("project") ?? undefined;
      const model = parsedUrl.searchParams.get("model") ?? undefined;
      try {
        const stats = buildStatsPayload({ version, project, model });
        sendJson(res, 200, stats, headOnly);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: message }, headOnly);
      }
      return;
    }

    if (pathname === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
      });
      if (headOnly) {
        res.end();
        return;
      }
      res.write("retry: 3000\n");
      try {
        res.write(formatSseStatsEvent());
      } catch {
        // Initial push failed; wait for watcher
      }
      sseClients.add(res);

      const cleanup = () => {
        sseClients.delete(res);
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    sendJson(res, 404, { error: "Not Found" }, headOnly);
  });

  // Bind strictly to 127.0.0.1 with automatic port fallback
  let lastErr: unknown;
  let bound = false;
  for (let i = 0; i < maxAttempts; i++) {
    const candidatePort = requestedPort === 0 ? 0 : requestedPort + i;
    if (candidatePort > 65535) {
      break;
    }
    try {
      boundPort = await listenOnPort(server, candidatePort);
      bound = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      lastErr = err;
      if (code === "EADDRINUSE" && requestedPort !== 0) {
        continue;
      }
      throw err;
    }
  }

  if (!bound) {
    const suffix =
      lastErr instanceof Error ? ` (${lastErr.message})` : "";
    throw new Error(
      `Could not bind UI server to ${LOCAL_HOST} starting at port ${requestedPort}${suffix}`,
    );
  }

  // Watch the Token Diet home directory so atomic renames to telemetry.json trigger SSE updates
  const telemetryHome = getTokenDietHome();
  fs.mkdirSync(telemetryHome, { recursive: true });

  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: fs.FSWatcher | undefined;

  try {
    watcher = fs.watch(telemetryHome, (_eventType, filename) => {
      if (closed) {
        return;
      }
      if (filename && String(filename) !== "telemetry.json") {
        return;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        broadcastStats();
      }, SSE_DEBOUNCE_MS);
    });
    watcher.on("error", () => {
      // Ignore watcher errors on teardown or transient OS events
    });
  } catch {
    // Directory watching unavailable; SSE still supports initial push + heartbeat
  }

  const heartbeatTimer = setInterval(() => {
    if (closed || sseClients.size === 0) {
      return;
    }
    for (const client of Array.from(sseClients)) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeatTimer.unref();

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    clearInterval(heartbeatTimer);

    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore
      }
      watcher = undefined;
    }

    for (const client of Array.from(sseClients)) {
      try {
        client.end();
      } catch {
        // Ignore
      }
    }
    sseClients.clear();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  };

  return {
    server,
    port: boundPort,
    url: `http://${LOCAL_HOST}:${boundPort}`,
    close,
  };
}
