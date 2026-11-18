import fs from "node:fs";
import path from "node:path";
import { validateTargetPath } from "./security.js";

const MAX_STRING_PREVIEW = 120;
const MAX_JSON_OBJECT_KEYS = 60;
const MAX_JSON_FOCUSED_ITEMS = 5;
const MAX_UNIT_CHARS = 8000;
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "llama-3.1-8b-instant";
const MAX_GROQ_INPUT_CHARS = 32000;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "com",
  "da",
  "das",
  "de",
  "do",
  "dos",
  "em",
  "for",
  "from",
  "in",
  "is",
  "it",
  "na",
  "no",
  "of",
  "on",
  "or",
  "os",
  "ou",
  "para",
  "por",
  "que",
  "se",
  "the",
  "this",
  "that",
  "to",
  "um",
  "uma",
  "with",
]);

interface GroqResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
}

function readTargetFile(filePath: string): string {
  const safePath = validateTargetPath(filePath, { kind: "file" });
  return fs.readFileSync(safePath, "utf8");
}

function jsonValueMatchesTerms(value: unknown, terms: string[]): boolean {
  if (terms.length === 0) {
    return false;
  }
  const hay = JSON.stringify(value).toLowerCase();
  return terms.some((term) => hay.includes(term));
}

function compressJsonValue(value: unknown, terms: string[] = []): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    if (value.length > MAX_STRING_PREVIEW) {
      const omitted = value.length - MAX_STRING_PREVIEW;
      return `${value.slice(0, MAX_STRING_PREVIEW)}... [${omitted} chars truncated]`;
    }
    return value;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return [];
    }
    if (terms.length > 0) {
      const matched = value.filter((item) => jsonValueMatchesTerms(item, terms));
      if (matched.length > 0) {
        const sample = matched.slice(0, MAX_JSON_FOCUSED_ITEMS).map((item) => compressJsonValue(item, terms));
        const remaining = value.length - sample.length;
        if (remaining > 0) {
          return [...sample, `... (${remaining} more items omitted)`];
        }
        return sample;
      }
    }
    const first = compressJsonValue(value[0], terms);
    if (value.length === 1) {
      return [first];
    }
    return [first, `... (${value.length - 1} more items omitted)`];
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const ordered =
      terms.length > 0
        ? [
            ...entries.filter(([k, v]) => terms.some((t) => k.toLowerCase().includes(t)) || jsonValueMatchesTerms(v, terms)),
            ...entries.filter(([k, v]) => !(terms.some((t) => k.toLowerCase().includes(t)) || jsonValueMatchesTerms(v, terms))),
          ]
        : entries;

    const limited = ordered.slice(0, MAX_JSON_OBJECT_KEYS);
    const out: Record<string, unknown> = {};
    for (const [key, val] of limited) {
      out[key] = compressJsonValue(val, terms);
    }
    if (ordered.length > MAX_JSON_OBJECT_KEYS) {
      out["..."] = `(${ordered.length - MAX_JSON_OBJECT_KEYS} more keys omitted)`;
    }
    return out;
  }

  return String(value);
}

function compressJsonLocally(raw: string, queryFocus?: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const terms = queryFocus?.trim() ? tokenizeQuery(queryFocus.trim()) : [];
    const compressed = compressJsonValue(parsed, terms);
    return JSON.stringify(compressed, null, 2);
  } catch {
    return null;
  }
}

interface TextUnit {
  kind: "heading" | "create_table" | "code" | "list_item" | "paragraph";
  startLine: number;
  endLine: number;
  text: string;
}

function isHeadingLine(line: string): boolean {
  return /^\s*#{1,6}\s+\S/.test(line);
}

function isCreateTableStart(line: string): boolean {
  return /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+|OR\s+REPLACE\s+)?TABLE\b/i.test(line);
}

function isListItemStart(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
}

function scanSqlStatementEnd(lines: string[], startIndex: number): number {
  let parenDepth = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];

      if (inSingleQuote) {
        if (ch === "'" && next === "'") {
          j += 1;
        } else if (ch === "'") {
          inSingleQuote = false;
        }
        continue;
      }

      if (inDoubleQuote) {
        if (ch === '"' && next === '"') {
          j += 1;
        } else if (ch === '"') {
          inDoubleQuote = false;
        }
        continue;
      }

      if (ch === "-" && next === "-") {
        break;
      }

      if (ch === "'") {
        inSingleQuote = true;
      } else if (ch === '"') {
        inDoubleQuote = true;
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === ";" && parenDepth === 0) {
        return i;
      }
    }
  }

  return lines.length - 1;
}

function segmentTextUnits(lines: string[]): TextUnit[] {
  const units: TextUnit[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (/^\s*```/.test(line)) {
      const start = i;
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      units.push({
        kind: "code",
        startLine: start,
        endLine: i - 1,
        text: lines.slice(start, i).join("\n"),
      });
      continue;
    }

    if (isHeadingLine(line)) {
      units.push({
        kind: "heading",
        startLine: i,
        endLine: i,
        text: line,
      });
      i += 1;
      continue;
    }

    if (isCreateTableStart(line)) {
      const endIdx = scanSqlStatementEnd(lines, i);
      units.push({
        kind: "create_table",
        startLine: i,
        endLine: endIdx,
        text: lines.slice(i, endIdx + 1).join("\n"),
      });
      i = endIdx + 1;
      continue;
    }

    if (isListItemStart(line)) {
      const start = i;
      const baseIndent = line.search(/\S/);
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i];
        const nextTrimmed = nextLine.trim();
        if (
          !nextTrimmed ||
          isHeadingLine(nextLine) ||
          isCreateTableStart(nextLine) ||
          /^\s*```/.test(nextLine)
        ) {
          break;
        }
        const nextIndent = nextLine.search(/\S/);
        if (isListItemStart(nextLine) && nextIndent <= baseIndent) {
          break;
        }
        if (!isListItemStart(nextLine) && nextIndent <= baseIndent) {
          break;
        }
        i += 1;
      }
      units.push({
        kind: "list_item",
        startLine: start,
        endLine: i - 1,
        text: lines.slice(start, i).join("\n"),
      });
      continue;
    }

    const start = i;
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i];
      if (
        !nextLine.trim() ||
        isHeadingLine(nextLine) ||
        isCreateTableStart(nextLine) ||
        isListItemStart(nextLine) ||
        /^\s*```/.test(nextLine)
      ) {
        break;
      }
      i += 1;
    }
    units.push({
      kind: "paragraph",
      startLine: start,
      endLine: i - 1,
      text: lines.slice(start, i).join("\n"),
    });
  }

  return units;
}

function tokenizeQuery(queryFocus: string): string[] {
  const rawTokens = queryFocus
    .toLowerCase()
    .split(/[^a-z0-9_\u00c0-\u024f]+/i)
    .filter(Boolean);

  const filtered = rawTokens.filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
  return filtered.length > 0 ? Array.from(new Set(filtered)) : Array.from(new Set(rawTokens));
}

function boundUnitText(text: string): string {
  if (text.length <= MAX_UNIT_CHARS) {
    return text;
  }
  const omitted = text.length - MAX_UNIT_CHARS;
  return `${text.slice(0, MAX_UNIT_CHARS)}... [${omitted} chars truncated]`;
}

function compressTextLocally(raw: string, queryFocus?: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const units = segmentTextUnits(lines);

  const focus = queryFocus?.trim();
  if (focus) {
    const terms = tokenizeQuery(focus);
    const keptParts: string[] = [];
    let matchedNonStructural = 0;

    for (const unit of units) {
      if (unit.kind === "heading" || unit.kind === "create_table") {
        keptParts.push(boundUnitText(unit.text));
        continue;
      }

      const lower = unit.text.toLowerCase();
      const matches = terms.some((term) => lower.includes(term));
      if (matches) {
        keptParts.push(boundUnitText(unit.text));
        matchedNonStructural += 1;
      }
    }

    if (keptParts.length === 0) {
      return `[No sections matched queryFocus "${focus}". Total lines: ${lines.length}]`;
    }

    if (matchedNonStructural === 0) {
      keptParts.push(
        `\n[Note: No body paragraphs matched queryFocus "${focus}"; showing structural headings/schemas only.]`
      );
    }

    return keptParts.join("\n\n").trim();
  }

  // Without queryFocus: keep first 25% structural lines/sections plus all headings & CREATE TABLE blocks
  const firstQuarterLineLimit = Math.max(1, Math.ceil(lines.length * 0.25));
  const keptParts: string[] = [];
  let omittedLines = 0;

  for (const unit of units) {
    const inFirstQuarter = unit.startLine < firstQuarterLineLimit;
    if (inFirstQuarter || unit.kind === "heading" || unit.kind === "create_table") {
      keptParts.push(boundUnitText(unit.text));
    } else {
      omittedLines += unit.endLine - unit.startLine + 1;
    }
  }

  const body = keptParts.join("\n\n").trim();
  if (omittedLines > 0) {
    return `${body}\n\n[... ${omittedLines} non-structural lines omitted ...]`;
  }
  return body;
}

async function tryGroqCompression(
  raw: string,
  ext: string,
  queryFocus?: string
): Promise<string | null> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }

  const inputPayload =
    raw.length > MAX_GROQ_INPUT_CHARS
      ? `${raw.slice(0, MAX_GROQ_INPUT_CHARS)}\n...[truncated for compression]`
      : raw;

  const instruction = queryFocus?.trim()
    ? `Extract an ultra-compact technical summary from this ${ext || "text"} file focused strictly on: "${queryFocus.trim()}". Keep exact symbol names, keys, schemas, headings, and critical facts. Omit filler.`
    : `Compress this ${ext || "text"} file into an ultra-compact structural summary keeping schemas, headings, key identifiers, and essential details while eliminating repetition and verbose prose.`;

  try {
    const response = await fetch(GROQ_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0,
        max_tokens: 1500,
        messages: [
          {
            role: "system",
            content:
              "You are a precision code and data compressor for AI coding agents. Output only the compressed structural content with zero preamble.",
          },
          {
            role: "user",
            content: `${instruction}\n\n---\n${inputPayload}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as GroqResponse;
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) {
      return null;
    }

    return content;
  } catch {
    return null;
  }
}

export async function compressFile(filePath: string, queryFocus?: string): Promise<string> {
  const raw = readTargetFile(filePath);
  if (!raw.trim()) {
    return "[Empty file]";
  }

  const ext = path.extname(filePath).toLowerCase();

  const groqResult = await tryGroqCompression(raw, ext, queryFocus);
  if (groqResult !== null) {
    return groqResult;
  }

  if (ext === ".json") {
    const jsonResult = compressJsonLocally(raw, queryFocus);
    if (jsonResult !== null) {
      return jsonResult;
    }
  }

  return compressTextLocally(raw, queryFocus);
}
