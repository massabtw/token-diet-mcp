import fs from "node:fs";
import path from "node:path";
import { validateTargetPath } from "./security.js";
import { estimateTokens } from "./telemetry.js";
import {
  analyzeWithTreeSitter,
  enforceTokenBudget,
  renderAstSkeleton,
  type AstSymbolInfo,
  type SkeletonDetailLevel,
  type SymbolVisibility,
} from "./treeSitterAst.js";

export type { SkeletonDetailLevel, SymbolVisibility };

export interface ExtractSkeletonOptions {
  maxTokens?: number;
  detailLevel?: SkeletonDetailLevel;
}

export interface SymbolRangeInfo {
  name: string;
  qualifiedName?: string;
  kind: string;
  startLine: number;
  endLine: number;
  visibility?: SymbolVisibility;
  isContainer?: boolean;
}

type Language = "python" | "csharp" | "tsjs" | "brace";

interface SymbolSpan {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  hasBody: boolean;
  isNested: boolean;
}

type TokenKind =
  | "word"
  | "number"
  | "string"
  | "regex"
  | "punct"
  | "comment_line"
  | "comment_block"
  | "directive"
  | "template_start"
  | "template_end"
  | "jsx_text"
  | "jsx_tag_close"
  | "jsx_expr_start"
  | "jsx_expr_end";

interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
  line: number;
  endLine: number;
}

type LexFrame =
  | { kind: "ts_template"; braceDepth: number }
  | {
      kind: "cs_interp";
      braceDepth: number;
      isVerbatim: boolean;
      rawQuoteCount: number;
      dollarCount: number;
    }
  | { kind: "jsx_open"; braceDepth: number; angleDepth: number; afterTagName: boolean }
  | { kind: "jsx_children" }
  | { kind: "jsx_expr"; braceDepth: number };

interface SourceEdit {
  start: number;
  end: number;
  replacement: string;
  isInsertion?: boolean;
}

const CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "foreach",
  "while",
  "do",
  "switch",
  "try",
  "catch",
  "finally",
  "using",
  "lock",
  "fixed",
  "checked",
  "unchecked",
  "unsafe",
  "return",
  "throw",
  "await",
  "yield",
  "typeof",
  "sizeof",
  "nameof",
  "new",
  "delete",
  "void",
]);

const CONTAINER_KEYWORDS = new Set([
  "namespace",
  "module",
  "class",
  "struct",
  "interface",
  "enum",
  "record",
]);

const REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "=>",
  "!",
  "~",
  "&",
  "|",
  "^",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
  "&&",
  "||",
  "??",
  "===",
  "!==",
  "==",
  "!=",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "...",
]);

const REGEX_PREV_WORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "else",
  "do",
  "export",
]);

const JSX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  "?",
  "=",
  "=>",
  "&&",
  "||",
  "??",
  "!",
  "+=",
  ":",
  "...",
]);

const JSX_PREV_WORDS = new Set([
  "return",
  "yield",
  "await",
  "case",
  "default",
  "else",
]);

const CONTINUATION_END_PUNCT = new Set([
  "=",
  "+",
  "-",
  "*",
  "/",
  "%",
  ",",
  ".",
  "?.",
  "?",
  ":",
  "|",
  "&",
  "=>",
  "&&",
  "||",
  "??",
  "(",
  "[",
  "{",
  "<",
]);

const CONTINUATION_START_PUNCT = new Set([
  ".",
  "?.",
  "[",
  "(",
  "?",
  ":",
  "|",
  "&",
  "=>",
  "&&",
  "||",
  "??",
  "+",
  "-",
  "*",
  "/",
  "%",
]);

const CONTINUATION_START_WORDS = new Set([
  "as",
  "satisfies",
  "extends",
  "implements",
  "instanceof",
  "in",
]);

function detectLanguage(filePath: string): { lang: Language; isJsx: boolean } {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".py") {
    return { lang: "python", isJsx: false };
  }
  if (ext === ".cs") {
    return { lang: "csharp", isJsx: false };
  }
  if (ext === ".tsx" || ext === ".jsx") {
    return { lang: "tsjs", isJsx: true };
  }
  if ([".ts", ".js", ".mjs", ".cjs"].includes(ext)) {
    return { lang: "tsjs", isJsx: false };
  }
  return { lang: "brace", isJsx: false };
}

function readNormalizedFile(filePath: string): { source: string; lines: string[] } {
  const safePath = validateTargetPath(filePath, { kind: "file" });
  const raw = fs.readFileSync(safePath, "utf8");
  const source = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return { source, lines: source.split("\n") };
}

function isWordStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isWordPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function computeLineStarts(source: string): number[] {
  const starts: number[] = [0, 0]; // 1-based: starts[1] = 0
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function looksLikeJsxElementStart(source: string, ltPos: number, prevSig: Token | undefined): boolean {
  const next = source[ltPos + 1];
  if (next === ">") {
    return true;
  }
  if (!next || !/[A-Za-z_$]/.test(next)) {
    return false;
  }

  // Scan tag identifier
  let p = ltPos + 1;
  while (p < source.length && /[A-Za-z0-9_$.]/.test(source[p])) {
    p += 1;
  }
  const chAfterTag = source[p];
  if (chAfterTag === ",") {
    // TSX generic arrow <T,>
    return false;
  }
  let q = p;
  while (q < source.length && (source[q] === " " || source[q] === "\t")) {
    q += 1;
  }
  if (source.slice(q, q + 7) === "extends" && !isWordPart(source[q + 7] ?? "")) {
    // TSX generic constraint <T extends ...>
    return false;
  }
  if (prevSig?.text === ":" && chAfterTag === ">") {
    let r = p + 1;
    while (r < source.length && /\s/.test(source[r])) {
      r += 1;
    }
    if (source[r] === "(") {
      // TS generic function type : <T>(x: T) => ...
      return false;
    }
  }
  return true;
}

function tokenizeBraceSource(source: string, lang: Language, isJsx: boolean): Token[] {
  const tokens: Token[] = [];
  const stack: LexFrame[] = [];
  let pos = 0;
  let line = 1;
  let prevSig: Token | undefined;

  const pushToken = (kind: TokenKind, text: string, start: number, end: number, startLine: number, endLine: number): void => {
    const tok: Token = { kind, text, start, end, line: startLine, endLine };
    tokens.push(tok);
    if (kind !== "comment_line" && kind !== "comment_block" && kind !== "directive") {
      prevSig = tok;
    }
  };

  const scanSimpleQuoted = (quoteChar: string, startPos: number, startLine: number): void => {
    pos = startPos + 1;
    while (pos < source.length) {
      const ch = source[pos];
      if (ch === "\\") {
        pos += 1;
        if (pos < source.length) {
          if (source[pos] === "\n") {
            line += 1;
          }
          pos += 1;
        }
        continue;
      }
      if (ch === quoteChar) {
        pos += 1;
        break;
      }
      if (ch === "\n") {
        line += 1;
      }
      pos += 1;
    }
    pushToken("string", source.slice(startPos, pos), startPos, pos, startLine, line);
  };

  const scanTsTemplate = (startPos: number, startLine: number): void => {
    let segStart = startPos;
    let segLine = startLine;
    // Skip opening backtick or closing brace already consumed by caller
    while (pos < source.length) {
      const ch = source[pos];
      if (ch === "\\") {
        pos += 1;
        if (pos < source.length) {
          if (source[pos] === "\n") {
            line += 1;
          }
          pos += 1;
        }
        continue;
      }
      if (ch === "$" && source[pos + 1] === "{") {
        if (pos > segStart) {
          pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
        }
        pushToken("template_start", "${", pos, pos + 2, line, line);
        pos += 2;
        stack.push({ kind: "ts_template", braceDepth: 0 });
        return;
      }
      if (ch === "`") {
        pos += 1;
        pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
        return;
      }
      if (ch === "\n") {
        line += 1;
      }
      pos += 1;
    }
    pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
  };

  const scanCsVerbatim = (startPos: number, startLine: number): void => {
    while (pos < source.length) {
      const ch = source[pos];
      if (ch === '"') {
        if (source[pos + 1] === '"') {
          pos += 2;
          continue;
        }
        pos += 1;
        break;
      }
      if (ch === "\n") {
        line += 1;
      }
      pos += 1;
    }
    pushToken("string", source.slice(startPos, pos), startPos, pos, startLine, line);
  };

  const scanCsRaw = (
    startPos: number,
    startLine: number,
    quoteCount: number,
    dollarCount: number
  ): void => {
    const segStart = startPos;
    const segLine = startLine;
    while (pos < source.length) {
      const ch = source[pos];
      if (dollarCount > 0 && ch === "{") {
        let openRun = 0;
        while (source[pos + openRun] === "{") {
          openRun += 1;
        }
        if (openRun >= dollarCount && openRun < dollarCount * 2) {
          if (pos > segStart) {
            pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
          }
          const interpStart = pos;
          pos += dollarCount;
          pushToken("template_start", "{".repeat(dollarCount), interpStart, pos, line, line);
          stack.push({
            kind: "cs_interp",
            braceDepth: 0,
            isVerbatim: false,
            rawQuoteCount: quoteCount,
            dollarCount,
          });
          return;
        }
        pos += openRun;
        continue;
      }
      if (ch === '"') {
        let qRun = 0;
        while (source[pos + qRun] === '"') {
          qRun += 1;
        }
        if (qRun >= quoteCount) {
          pos += quoteCount;
          pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
          return;
        }
        pos += qRun;
        continue;
      }
      if (ch === "\n") {
        line += 1;
      }
      pos += 1;
    }
    pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
  };

  const scanCsInterpolated = (startPos: number, startLine: number, isVerbatim: boolean): void => {
    const segStart = startPos;
    const segLine = startLine;
    while (pos < source.length) {
      const ch = source[pos];
      if (!isVerbatim && ch === "\\") {
        pos += 1;
        if (pos < source.length) {
          if (source[pos] === "\n") {
            line += 1;
          }
          pos += 1;
        }
        continue;
      }
      if (isVerbatim && ch === '"' && source[pos + 1] === '"') {
        pos += 2;
        continue;
      }
      if (ch === "{" && source[pos + 1] === "{") {
        pos += 2;
        continue;
      }
      if (ch === "}" && source[pos + 1] === "}") {
        pos += 2;
        continue;
      }
      if (ch === "{") {
        if (pos > segStart) {
          pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
        }
        pushToken("template_start", "{", pos, pos + 1, line, line);
        pos += 1;
        stack.push({
          kind: "cs_interp",
          braceDepth: 0,
          isVerbatim,
          rawQuoteCount: 0,
          dollarCount: 1,
        });
        return;
      }
      if (ch === '"') {
        pos += 1;
        pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
        return;
      }
      if (ch === "\n") {
        line += 1;
      }
      pos += 1;
    }
    pushToken("string", source.slice(segStart, pos), segStart, pos, segLine, line);
  };

  while (pos < source.length) {
    const top = stack[stack.length - 1];

    // Inside JSX children text
    if (top?.kind === "jsx_children") {
      const startPos = pos;
      const startLine = line;
      while (pos < source.length) {
        const ch = source[pos];
        if (ch === "{") {
          if (pos > startPos) {
            pushToken("jsx_text", source.slice(startPos, pos), startPos, pos, startLine, line);
          }
          pushToken("jsx_expr_start", "{", pos, pos + 1, line, line);
          pos += 1;
          stack.push({ kind: "jsx_expr", braceDepth: 0 });
          break;
        }
        if (ch === "<") {
          if (source[pos + 1] === "/") {
            if (pos > startPos) {
              pushToken("jsx_text", source.slice(startPos, pos), startPos, pos, startLine, line);
            }
            const closeStart = pos;
            const closeLine = line;
            pos += 2;
            while (pos < source.length && source[pos] !== ">") {
              if (source[pos] === "\n") {
                line += 1;
              }
              pos += 1;
            }
            if (source[pos] === ">") {
              pos += 1;
            }
            pushToken(
              "jsx_tag_close",
              source.slice(closeStart, pos),
              closeStart,
              pos,
              closeLine,
              line
            );
            stack.pop();
            break;
          }
          if (source[pos + 1] === ">" || (source[pos + 1] && /[A-Za-z_$]/.test(source[pos + 1]))) {
            if (pos > startPos) {
              pushToken("jsx_text", source.slice(startPos, pos), startPos, pos, startLine, line);
            }
            const openStart = pos;
            pos += 1;
            pushToken("punct", "<", openStart, pos, line, line);
            stack.push({
              kind: "jsx_open",
              braceDepth: 0,
              angleDepth: 0,
              afterTagName: false,
            });
            break;
          }
        }
        if (ch === "\n") {
          line += 1;
        }
        pos += 1;
      }
      if (pos >= source.length && pos > startPos && top === stack[stack.length - 1]) {
        pushToken("jsx_text", source.slice(startPos, pos), startPos, pos, startLine, line);
      }
      continue;
    }

    const ch = source[pos];

    // Skip whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\v" || ch === "\f") {
      pos += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      pos += 1;
      continue;
    }

    // Comments
    if (ch === "/" && source[pos + 1] === "/") {
      const startPos = pos;
      const startLine = line;
      pos += 2;
      while (pos < source.length && source[pos] !== "\n") {
        pos += 1;
      }
      pushToken("comment_line", source.slice(startPos, pos), startPos, pos, startLine, line);
      continue;
    }
    if (ch === "/" && source[pos + 1] === "*") {
      const startPos = pos;
      const startLine = line;
      pos += 2;
      while (pos < source.length && !(source[pos] === "*" && source[pos + 1] === "/")) {
        if (source[pos] === "\n") {
          line += 1;
        }
        pos += 1;
      }
      if (pos < source.length) {
        pos += 2;
      }
      pushToken("comment_block", source.slice(startPos, pos), startPos, pos, startLine, line);
      continue;
    }

    // C# preprocessor directives
    if (lang === "csharp" && ch === "#" && (!top || top.kind !== "jsx_open")) {
      const startPos = pos;
      const startLine = line;
      while (pos < source.length && source[pos] !== "\n") {
        pos += 1;
      }
      pushToken("directive", source.slice(startPos, pos), startPos, pos, startLine, line);
      continue;
    }

    // Inside JSX opening tag <Tag ...>
    if (top?.kind === "jsx_open") {
      if (ch === "/" && source[pos + 1] === ">") {
        pushToken("jsx_tag_close", "/>", pos, pos + 2, line, line);
        pos += 2;
        stack.pop();
        continue;
      }
      if (ch === "<" && top.afterTagName) {
        top.angleDepth += 1;
        pushToken("punct", "<", pos, pos + 1, line, line);
        pos += 1;
        continue;
      }
      if (ch === ">") {
        if (top.angleDepth > 0) {
          top.angleDepth -= 1;
          pushToken("punct", ">", pos, pos + 1, line, line);
          pos += 1;
          continue;
        }
        pushToken("punct", ">", pos, pos + 1, line, line);
        pos += 1;
        stack[stack.length - 1] = { kind: "jsx_children" };
        continue;
      }
      if (ch === "{") {
        pushToken("jsx_expr_start", "{", pos, pos + 1, line, line);
        pos += 1;
        stack.push({ kind: "jsx_expr", braceDepth: 0 });
        continue;
      }
    }

    // Template / interpolated string brace tracking
    if (top?.kind === "ts_template") {
      if (ch === "{") {
        top.braceDepth += 1;
        pushToken("punct", "{", pos, pos + 1, line, line);
        pos += 1;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth > 0) {
          top.braceDepth -= 1;
          pushToken("punct", "}", pos, pos + 1, line, line);
          pos += 1;
          continue;
        }
        pushToken("template_end", "}", pos, pos + 1, line, line);
        pos += 1;
        stack.pop();
        scanTsTemplate(pos, line);
        continue;
      }
    } else if (top?.kind === "cs_interp") {
      if (ch === "{") {
        top.braceDepth += 1;
        pushToken("punct", "{", pos, pos + 1, line, line);
        pos += 1;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth > 0) {
          top.braceDepth -= 1;
          pushToken("punct", "}", pos, pos + 1, line, line);
          pos += 1;
          continue;
        }
        if (top.rawQuoteCount > 0) {
          const endStart = pos;
          let closeRun = 0;
          while (source[pos + closeRun] === "}" && closeRun < top.dollarCount) {
            closeRun += 1;
          }
          pos += closeRun;
          pushToken("template_end", source.slice(endStart, pos), endStart, pos, line, line);
          stack.pop();
          scanCsRaw(pos, line, top.rawQuoteCount, top.dollarCount);
          continue;
        }
        pushToken("template_end", "}", pos, pos + 1, line, line);
        pos += 1;
        stack.pop();
        scanCsInterpolated(pos, line, top.isVerbatim);
        continue;
      }
    } else if (top?.kind === "jsx_expr") {
      if (ch === "{") {
        top.braceDepth += 1;
        pushToken("punct", "{", pos, pos + 1, line, line);
        pos += 1;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth > 0) {
          top.braceDepth -= 1;
          pushToken("punct", "}", pos, pos + 1, line, line);
          pos += 1;
          continue;
        }
        pushToken("jsx_expr_end", "}", pos, pos + 1, line, line);
        pos += 1;
        stack.pop();
        continue;
      }
    }

    // C# special string prefixes
    if (lang === "csharp") {
      if (ch === "@" && source[pos + 1] === '"') {
        const startPos = pos;
        const startLine = line;
        pos += 2;
        scanCsVerbatim(startPos, startLine);
        continue;
      }
      if (
        (ch === "$" && source[pos + 1] === "@" && source[pos + 2] === '"') ||
        (ch === "@" && source[pos + 1] === "$" && source[pos + 2] === '"')
      ) {
        const startPos = pos;
        const startLine = line;
        pos += 3;
        scanCsInterpolated(startPos, startLine, true);
        continue;
      }
      if (ch === "$") {
        let dollars = 0;
        while (source[pos + dollars] === "$") {
          dollars += 1;
        }
        if (source[pos + dollars] === '"') {
          let quotes = 0;
          while (source[pos + dollars + quotes] === '"') {
            quotes += 1;
          }
          if (quotes >= 3) {
            const startPos = pos;
            const startLine = line;
            pos += dollars + quotes;
            scanCsRaw(startPos, startLine, quotes, dollars);
            continue;
          }
          if (dollars === 1) {
            const startPos = pos;
            const startLine = line;
            pos += 2;
            scanCsInterpolated(startPos, startLine, false);
            continue;
          }
        }
      }
      if (ch === '"' && source[pos + 1] === '"' && source[pos + 2] === '"') {
        let quotes = 0;
        while (source[pos + quotes] === '"') {
          quotes += 1;
        }
        const startPos = pos;
        const startLine = line;
        pos += quotes;
        scanCsRaw(startPos, startLine, quotes, 0);
        continue;
      }
    }

    // Standard strings
    if (ch === '"' || ch === "'") {
      scanSimpleQuoted(ch, pos, line);
      continue;
    }

    // TS/JS template literal
    if (lang === "tsjs" && ch === "`") {
      const startPos = pos;
      const startLine = line;
      pos += 1;
      scanTsTemplate(startPos, startLine);
      continue;
    }

    // TS/JS regex literal
    if (lang === "tsjs" && ch === "/") {
      const afterCloseParenOrBrace =
        prevSig?.kind === "punct" && (prevSig.text === ")" || prevSig.text === "}");
      const canBeRegex =
        !prevSig ||
        prevSig.kind === "template_start" ||
        prevSig.kind === "jsx_expr_start" ||
        (prevSig.kind === "punct" && REGEX_PREV_PUNCT.has(prevSig.text)) ||
        (prevSig.kind === "word" && REGEX_PREV_WORDS.has(prevSig.text)) ||
        afterCloseParenOrBrace;

      if (canBeRegex) {
        const savedPos = pos;
        const savedLine = line;
        pos += 1;
        let inClass = false;
        let closed = false;
        while (pos < source.length && source[pos] !== "\n") {
          const rch = source[pos];
          if (rch === "\\") {
            if (pos + 1 < source.length && source[pos + 1] !== "\n") {
              pos += 2;
              continue;
            }
            break;
          }
          if (rch === "[" && !inClass) {
            inClass = true;
            pos += 1;
            continue;
          }
          if (rch === "]" && inClass) {
            inClass = false;
            pos += 1;
            continue;
          }
          if (rch === "/" && !inClass) {
            pos += 1;
            while (pos < source.length && /[a-zA-Z]/.test(source[pos])) {
              pos += 1;
            }
            closed = true;
            break;
          }
          pos += 1;
        }
        if (closed && afterCloseParenOrBrace) {
          // Disambiguate `(a + b) / c / 2` division from `if (cond) /regex/.test(s)`
          let look = pos;
          while (look < source.length && (source[look] === " " || source[look] === "\t")) {
            look += 1;
          }
          const nextCh = source[look] ?? "";
          if (/[A-Za-z0-9_$"'`([]/.test(nextCh)) {
            closed = false;
          }
        }
        if (closed) {
          pushToken("regex", source.slice(savedPos, pos), savedPos, pos, savedLine, line);
          continue;
        }
        pos = savedPos;
        line = savedLine;
      }
    }

    // JSX start check in TSX/JSX
    if (isJsx && ch === "<" && (!top || top.kind !== "jsx_open")) {
      const canStartJsx =
        !prevSig ||
        prevSig.kind === "template_start" ||
        prevSig.kind === "jsx_expr_start" ||
        (prevSig.kind === "punct" && JSX_PREV_PUNCT.has(prevSig.text)) ||
        (prevSig.kind === "word" && JSX_PREV_WORDS.has(prevSig.text));

      if (canStartJsx && looksLikeJsxElementStart(source, pos, prevSig)) {
        pushToken("punct", "<", pos, pos + 1, line, line);
        pos += 1;
        stack.push({
          kind: "jsx_open",
          braceDepth: 0,
          angleDepth: 0,
          afterTagName: false,
        });
        continue;
      }
    }

    // Identifiers / words
    if (isWordStart(ch)) {
      const startPos = pos;
      pos += 1;
      while (pos < source.length && isWordPart(source[pos])) {
        pos += 1;
      }
      if (top?.kind === "jsx_open" && !top.afterTagName) {
        while (pos < source.length && source[pos] === "." && isWordStart(source[pos + 1] ?? "")) {
          pos += 1;
          while (pos < source.length && isWordPart(source[pos])) {
            pos += 1;
          }
        }
        top.afterTagName = true;
      }
      pushToken("word", source.slice(startPos, pos), startPos, pos, line, line);
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      const startPos = pos;
      pos += 1;
      while (pos < source.length && /[0-9a-zA-Z_.]/.test(source[pos])) {
        pos += 1;
      }
      pushToken("number", source.slice(startPos, pos), startPos, pos, line, line);
      continue;
    }

    // Multi-char punctuation (note: do NOT merge >> so nested generics close individually)
    const two = source.slice(pos, pos + 2);
    const three = source.slice(pos, pos + 3);
    if (three === "===" || three === "!==" || three === "..." || three === "??=") {
      pushToken("punct", three, pos, pos + 3, line, line);
      pos += 3;
      continue;
    }
    if (
      two === "=>" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "?." ||
      two === "::" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "++" ||
      two === "--"
    ) {
      pushToken("punct", two, pos, pos + 2, line, line);
      pos += 2;
      continue;
    }

    pushToken("punct", ch, pos, pos + 1, line, line);
    pos += 1;
  }

  return tokens;
}

function findMatchingBrace(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.text === "{") {
      depth += 1;
    } else if (tok.kind === "punct" && tok.text === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return tokens.length - 1;
}

function findMatchingParen(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.text === "(") {
      depth += 1;
    } else if (tok.kind === "punct" && tok.text === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return tokens.length - 1;
}

function findMatchingBracket(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.text === "[") {
      depth += 1;
    } else if (tok.kind === "punct" && tok.text === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return tokens.length - 1;
}

function isAsiEnd(tokens: Token[], curIdx: number): boolean {
  const cur = tokens[curIdx];
  const next = tokens[curIdx + 1];
  if (!next) {
    return true;
  }
  if (next.line === cur.endLine) {
    return false;
  }
  if (cur.kind === "punct" && CONTINUATION_END_PUNCT.has(cur.text)) {
    return false;
  }
  if (next.kind === "punct" && CONTINUATION_START_PUNCT.has(next.text)) {
    return false;
  }
  if (next.kind === "word" && CONTINUATION_START_WORDS.has(next.text)) {
    return false;
  }
  return true;
}

function scanStatementEnd(tokens: Token[], startIdx: number, limitIdx: number, lang: Language): number {
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  for (let i = startIdx; i < limitIdx; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct") {
      if (tok.text === "(") pDepth += 1;
      else if (tok.text === ")" && pDepth > 0) pDepth -= 1;
      else if (tok.text === "[") bDepth += 1;
      else if (tok.text === "]" && bDepth > 0) bDepth -= 1;
      else if (tok.text === "{") brDepth += 1;
      else if (tok.text === "}" && brDepth > 0) brDepth -= 1;
      else if (tok.text === ";" && pDepth === 0 && bDepth === 0 && brDepth === 0) {
        return i;
      }
    }
    if (
      lang === "tsjs" &&
      pDepth === 0 &&
      bDepth === 0 &&
      brDepth === 0 &&
      i + 1 < limitIdx &&
      isAsiEnd(tokens, i)
    ) {
      return i;
    }
  }
  return limitIdx - 1;
}

function findFunctionBodyBrace(
  tokens: Token[],
  closeParenIdx: number,
  limitIdx: number,
  lang: Language
): number {
  let pDepth = 0;
  let bDepth = 0;
  let aDepth = 0;
  let inReturnType = false;

  for (let k = closeParenIdx + 1; k < limitIdx; k++) {
    const tok = tokens[k];
    const prev = tokens[k - 1];

    if (tok.kind === "punct") {
      if (tok.text === "(") {
        pDepth += 1;
        continue;
      }
      if (tok.text === ")") {
        if (pDepth > 0) pDepth -= 1;
        continue;
      }
      if (tok.text === "[") {
        bDepth += 1;
        continue;
      }
      if (tok.text === "]") {
        if (bDepth > 0) bDepth -= 1;
        continue;
      }
      if (tok.text === "<" && pDepth === 0 && bDepth === 0) {
        aDepth += 1;
        continue;
      }
      if (tok.text === ">" && pDepth === 0 && bDepth === 0 && aDepth > 0) {
        aDepth -= 1;
        continue;
      }

      if (pDepth === 0 && bDepth === 0 && aDepth === 0) {
        if (tok.text === ";") {
          return -1;
        }
        if (tok.text === ":" && lang === "tsjs") {
          inReturnType = true;
          continue;
        }
        if (tok.text === "=>" && !inReturnType) {
          // C# expression-bodied member or unexpected arrow
          return -1;
        }
        if (tok.text === "{") {
          if (lang === "tsjs" && inReturnType) {
            // Check whether `{` starts an inline TS return object type or the function body
            const prevIsTypeOperator =
              prev &&
              prev.kind === "punct" &&
              (prev.text === ":" ||
                prev.text === "|" ||
                prev.text === "&" ||
                prev.text === "=>" ||
                prev.text === "?");

            if (prevIsTypeOperator) {
              const closeTypeIdx = findMatchingBrace(tokens, k);
              const afterType = tokens[closeTypeIdx + 1];
              if (
                afterType &&
                afterType.kind === "punct" &&
                (afterType.text === "{" ||
                  afterType.text === "|" ||
                  afterType.text === "&" ||
                  afterType.text === "[")
              ) {
                k = closeTypeIdx;
                continue;
              }
              return -1;
            }
          }
          return k;
        }
      }
    }

    if (
      lang === "tsjs" &&
      pDepth === 0 &&
      bDepth === 0 &&
      aDepth === 0 &&
      k + 1 < limitIdx &&
      isAsiEnd(tokens, k)
    ) {
      // Allow newline right before opening `{`
      const next = tokens[k + 1];
      if (next && next.kind === "punct" && next.text === "{") {
        continue;
      }
      return -1;
    }
  }

  return -1;
}

function getMethodNameBeforeParen(tokens: Token[], openParenIdx: number, startIdx: number): string {
  let idx = openParenIdx - 1;
  if (idx < startIdx) {
    return "anonymous";
  }

  // Skip <T1, T2> generic type parameters before `(`
  if (tokens[idx].kind === "punct" && tokens[idx].text === ">") {
    let aDepth = 1;
    idx -= 1;
    while (idx >= startIdx && aDepth > 0) {
      if (tokens[idx].kind === "punct" && tokens[idx].text === ">") aDepth += 1;
      else if (tokens[idx].kind === "punct" && tokens[idx].text === "<") aDepth -= 1;
      idx -= 1;
    }
  }

  if (idx >= startIdx) {
    const tok = tokens[idx];
    if (tok.kind === "word") {
      if (idx > startIdx && tokens[idx - 1].kind === "punct" && tokens[idx - 1].text === "~") {
        return `~${tok.text}`;
      }
      return tok.text;
    }
    if (tok.kind === "punct" && idx > startIdx && tokens[idx - 1].text === "operator") {
      return `operator${tok.text}`;
    }
  }

  return "anonymous";
}

function skipGenericAngleGroup(tokens: Token[], openAngleIdx: number, limitIdx: number): number {
  let aDepth = 0;
  for (let k = openAngleIdx; k <= limitIdx; k++) {
    const t = tokens[k];
    if (t.kind === "punct") {
      if (t.text === "<") aDepth += 1;
      else if (t.text === ">") {
        aDepth -= 1;
        if (aDepth === 0) {
          return k;
        }
      }
    }
  }
  return openAngleIdx;
}

function findRhsArrowOrFunction(
  tokens: Token[],
  eqIdx: number,
  stmtEndIdx: number
): { kind: "brace" | "paren"; openIdx: number; closeIdx: number } | null {
  // Pass 1: top-level `=>` or `function` in RHS (depth 0)
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;

  for (let k = eqIdx + 1; k <= stmtEndIdx; k++) {
    const tok = tokens[k];
    const prev = tokens[k - 1];
    if (tok.kind === "punct") {
      if (
        tok.text === "<" &&
        pDepth === 0 &&
        bDepth === 0 &&
        brDepth === 0 &&
        (k === eqIdx + 1 || (prev?.kind === "word" && prev.text === "async"))
      ) {
        k = skipGenericAngleGroup(tokens, k, stmtEndIdx);
        continue;
      }
      if (tok.text === "(") pDepth += 1;
      else if (tok.text === ")" && pDepth > 0) pDepth -= 1;
      else if (tok.text === "[") bDepth += 1;
      else if (tok.text === "]" && bDepth > 0) bDepth -= 1;
      else if (tok.text === "{") brDepth += 1;
      else if (tok.text === "}" && brDepth > 0) brDepth -= 1;
      else if (tok.text === "=>" && pDepth === 0 && bDepth === 0 && brDepth === 0) {
        const next = tokens[k + 1];
        if (next && next.kind === "punct" && next.text === "{") {
          const closeBraceIdx = findMatchingBrace(tokens, k + 1);
          const afterClose = tokens[closeBraceIdx + 1];
          // Guard against unparenthesized TS function return type `=> { a: number } => { ... }`
          if (afterClose && afterClose.kind === "punct" && afterClose.text === "=>") {
            continue;
          }
          return { kind: "brace", openIdx: k + 1, closeIdx: closeBraceIdx };
        }
        if (next && next.kind === "punct" && next.text === "(") {
          const closeParenIdx = findMatchingParen(tokens, k + 1);
          return { kind: "paren", openIdx: k + 1, closeIdx: closeParenIdx };
        }
      }
    } else if (
      tok.kind === "word" &&
      tok.text === "function" &&
      pDepth === 0 &&
      bDepth === 0 &&
      brDepth === 0
    ) {
      let p = k + 1;
      while (p <= stmtEndIdx && !(tokens[p].kind === "punct" && tokens[p].text === "(")) {
        p += 1;
      }
      if (p <= stmtEndIdx) {
        const closeP = findMatchingParen(tokens, p);
        const bodyIdx = findFunctionBodyBrace(tokens, closeP, stmtEndIdx + 1, "tsjs");
        if (bodyIdx !== -1) {
          return { kind: "brace", openIdx: bodyIdx, closeIdx: findMatchingBrace(tokens, bodyIdx) };
        }
      }
    }
  }

  // Pass 2: React HOC wrapped arrow / function at paren depth 1 (e.g., React.memo((...) => { ... }))
  pDepth = 0;
  bDepth = 0;
  brDepth = 0;
  for (let k = eqIdx + 1; k <= stmtEndIdx; k++) {
    const tok = tokens[k];
    if (tok.kind === "punct") {
      if (tok.text === "(") pDepth += 1;
      else if (tok.text === ")" && pDepth > 0) pDepth -= 1;
      else if (tok.text === "[") bDepth += 1;
      else if (tok.text === "]" && bDepth > 0) bDepth -= 1;
      else if (tok.text === "{") brDepth += 1;
      else if (tok.text === "}" && brDepth > 0) brDepth -= 1;
      else if (tok.text === "=>" && pDepth === 1 && bDepth === 0 && brDepth === 0) {
        const next = tokens[k + 1];
        if (next && next.kind === "punct" && next.text === "{") {
          const closeBraceIdx = findMatchingBrace(tokens, k + 1);
          return { kind: "brace", openIdx: k + 1, closeIdx: closeBraceIdx };
        }
        if (next && next.kind === "punct" && next.text === "(") {
          const closeParenIdx = findMatchingParen(tokens, k + 1);
          return { kind: "paren", openIdx: k + 1, closeIdx: closeParenIdx };
        }
      }
    } else if (
      tok.kind === "word" &&
      tok.text === "function" &&
      pDepth === 1 &&
      bDepth === 0 &&
      brDepth === 0
    ) {
      let p = k + 1;
      while (p <= stmtEndIdx && !(tokens[p].kind === "punct" && tokens[p].text === "(")) {
        p += 1;
      }
      if (p <= stmtEndIdx) {
        const closeP = findMatchingParen(tokens, p);
        const bodyIdx = findFunctionBodyBrace(tokens, closeP, stmtEndIdx + 1, "tsjs");
        if (bodyIdx !== -1) {
          return { kind: "brace", openIdx: bodyIdx, closeIdx: findMatchingBrace(tokens, bodyIdx) };
        }
      }
    }
  }

  return null;
}

function parseBraceBlock(
  codeTokens: Token[],
  startIdx: number,
  endIdx: number,
  scopeKind: "root" | "container",
  lang: Language,
  lineStarts: number[],
  source: string,
  symbols: SymbolSpan[],
  edits: SourceEdit[],
  collectOnlyNestedSymbols: boolean
): void {
  const addLinePrefix = (lineNum: number, startLine: number, endLine: number, declStartOff?: number): void => {
    if (collectOnlyNestedSymbols) {
      return;
    }
    const lineStartOff = lineStarts[lineNum] ?? 0;
    let indentOff = lineStartOff;
    while (indentOff < source.length && (source[indentOff] === " " || source[indentOff] === "\t")) {
      indentOff += 1;
    }
    const insertOff =
      declStartOff !== undefined && declStartOff > indentOff ? declStartOff : indentOff;
    edits.push({
      start: insertOff,
      end: insertOff,
      replacement: `[L${startLine}-L${endLine}] `,
      isInsertion: true,
    });
  };

  const addBodyCollapse = (openIdx: number, closeIdx: number, kind: "brace" | "paren"): void => {
    if (collectOnlyNestedSymbols) {
      return;
    }
    const openTok = codeTokens[openIdx];
    const closeTok = codeTokens[closeIdx];
    const hiddenLines = closeTok.line - openTok.line - 1;
    if (hiddenLines <= 3) {
      return;
    }
    const prevTok = codeTokens[openIdx - 1];
    const replaceStart = prevTok ? prevTok.end : openTok.start;
    const replacement =
      kind === "brace"
        ? ` { /* [${hiddenLines} lines hidden - call diet_read_symbol to read implementation] */ }`
        : ` ( /* [${hiddenLines} lines hidden - call diet_read_symbol to read implementation] */ )`;

    edits.push({
      start: replaceStart,
      end: closeTok.end,
      replacement,
    });
  };

  let i = startIdx;
  while (i < endIdx) {
    // 1. Skip leading decorators / C# attributes
    while (i < endIdx) {
      const cur = codeTokens[i];
      if (cur.kind === "punct" && cur.text === "@") {
        i += 1;
        while (
          i < endIdx &&
          (codeTokens[i].kind === "word" || (codeTokens[i].kind === "punct" && codeTokens[i].text === "."))
        ) {
          i += 1;
        }
        if (i < endIdx && codeTokens[i].kind === "punct" && codeTokens[i].text === "(") {
          i = findMatchingParen(codeTokens, i) + 1;
        }
        continue;
      }
      if (lang === "csharp" && cur.kind === "punct" && cur.text === "[") {
        i = findMatchingBracket(codeTokens, i) + 1;
        continue;
      }
      break;
    }

    if (i >= endIdx) {
      break;
    }

    const declStart = codeTokens[i];

    // Skip stray semicolons
    if (declStart.kind === "punct" && declStart.text === ";") {
      i += 1;
      continue;
    }

    // 2. import / using directives / package
    if (declStart.kind === "word") {
      if (
        declStart.text === "import" &&
        codeTokens[i + 1]?.text !== "(" &&
        codeTokens[i + 1]?.text !== "."
      ) {
        const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
        i = endStmt + 1;
        continue;
      }
      if (
        (declStart.text === "using" ||
          (declStart.text === "global" && codeTokens[i + 1]?.text === "using")) &&
        codeTokens[i + 1]?.text !== "("
      ) {
        const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
        i = endStmt + 1;
        continue;
      }
      if (declStart.text === "package" && lang === "brace") {
        const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
        i = endStmt + 1;
        continue;
      }
      if (declStart.text === "export") {
        const t1 = codeTokens[i + 1];
        if (
          t1?.text === "*" ||
          t1?.text === "{" ||
          (t1?.text === "type" && codeTokens[i + 2]?.text === "{")
        ) {
          const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
          i = endStmt + 1;
          continue;
        }
      }
    }

    // 3. Scan header up to container / type / function / method / variable / control flow
    let j = i;
    let pDepth = 0;
    let bDepth = 0;
    let aDepth = 0;
    let sawEquals = false;
    let sawColon = false;
    let sawWhere = false;
    let firstParenOpen = -1;
    let containerTokIdx = -1;
    let functionKwIdx = -1;
    let typeKwIdx = -1;
    let eqIdx = -1;
    let firstBraceIdx = -1;
    let handled = false;

    while (j < endIdx) {
      const tok = codeTokens[j];
      const prev = j > i ? codeTokens[j - 1] : undefined;

      if (tok.kind === "punct") {
        if (tok.text === "(") {
          if (pDepth === 0 && bDepth === 0 && aDepth === 0 && firstParenOpen === -1 && !sawEquals) {
            firstParenOpen = j;
          }
          pDepth += 1;
          j += 1;
          continue;
        }
        if (tok.text === ")") {
          if (pDepth > 0) pDepth -= 1;
          j += 1;
          continue;
        }
        if (tok.text === "[") {
          bDepth += 1;
          j += 1;
          continue;
        }
        if (tok.text === "]") {
          if (bDepth > 0) bDepth -= 1;
          j += 1;
          continue;
        }
        if (tok.text === "<" && pDepth === 0 && bDepth === 0 && !sawEquals && prev?.text !== "operator") {
          aDepth += 1;
          j += 1;
          continue;
        }
        if (tok.text === ">" && pDepth === 0 && bDepth === 0 && aDepth > 0) {
          aDepth -= 1;
          j += 1;
          continue;
        }

        if (pDepth === 0 && bDepth === 0 && aDepth === 0) {
          if (tok.text === "=" && !sawEquals) {
            sawEquals = true;
            eqIdx = j;
            break;
          }
          if (tok.text === ":") {
            sawColon = true;
          }
          if (tok.text === "{") {
            firstBraceIdx = j;
            break;
          }
          if (tok.text === ";") {
            break;
          }
        }
      } else if (tok.kind === "word" && pDepth === 0 && bDepth === 0 && aDepth === 0) {
        if (tok.text === "where" && lang === "csharp") {
          sawWhere = true;
        }
        if (
          CONTAINER_KEYWORDS.has(tok.text) &&
          !sawEquals &&
          !sawColon &&
          !sawWhere &&
          firstParenOpen === -1 &&
          prev?.text !== "."
        ) {
          containerTokIdx = j;
          break;
        }
        if (
          tok.text === "function" &&
          !sawEquals &&
          firstParenOpen === -1 &&
          prev?.text !== "."
        ) {
          functionKwIdx = j;
          break;
        }
        if (
          lang === "tsjs" &&
          tok.text === "type" &&
          (j === i || (j === i + 1 && (codeTokens[i].text === "export" || codeTokens[i].text === "declare"))) &&
          codeTokens[j + 1]?.kind === "word"
        ) {
          typeKwIdx = j;
          break;
        }
      }

      if (
        lang === "tsjs" &&
        pDepth === 0 &&
        bDepth === 0 &&
        aDepth === 0 &&
        j + 1 < endIdx &&
        isAsiEnd(codeTokens, j)
      ) {
        const nextTok = codeTokens[j + 1];
        if (!(nextTok.kind === "punct" && nextTok.text === "{")) {
          break;
        }
      }

      j += 1;
    }

    // 3a. Container declaration (namespace, module, class, struct, interface, enum, record)
    if (containerTokIdx !== -1) {
      const kw = codeTokens[containerTokIdx].text;
      let name = "anonymous";
      const nameTok = codeTokens[containerTokIdx + 1];
      if (nameTok?.kind === "word") {
        name = nameTok.text;
        if (kw === "namespace") {
          let np = containerTokIdx + 2;
          while (
            np + 1 < endIdx &&
            codeTokens[np].kind === "punct" &&
            codeTokens[np].text === "." &&
            codeTokens[np + 1].kind === "word"
          ) {
            name += `.${codeTokens[np + 1].text}`;
            np += 2;
          }
        }
      } else if (nameTok?.kind === "string") {
        name = nameTok.text.slice(1, -1);
      }

      // Scan forward for `{` or `;`
      let k = containerTokIdx + 1;
      let cpDepth = 0;
      let cbDepth = 0;
      let caDepth = 0;
      let openBrace = -1;
      let semiIdx = -1;
      while (k < endIdx) {
        const t = codeTokens[k];
        if (t.kind === "punct") {
          if (t.text === "(") cpDepth += 1;
          else if (t.text === ")" && cpDepth > 0) cpDepth -= 1;
          else if (t.text === "[") cbDepth += 1;
          else if (t.text === "]" && cbDepth > 0) cbDepth -= 1;
          else if (t.text === "<" && cpDepth === 0 && cbDepth === 0) caDepth += 1;
          else if (t.text === ">" && cpDepth === 0 && cbDepth === 0 && caDepth > 0) caDepth -= 1;
          else if (t.text === "{" && cpDepth === 0 && cbDepth === 0 && caDepth === 0) {
            openBrace = k;
            break;
          } else if (t.text === ";" && cpDepth === 0 && cbDepth === 0 && caDepth === 0) {
            semiIdx = k;
            break;
          }
        }
        k += 1;
      }

      if (openBrace !== -1) {
        const closeBrace = findMatchingBrace(codeTokens, openBrace);
        const endLine = codeTokens[closeBrace].line;
        symbols.push({
          name,
          kind: kw,
          startLine: declStart.line,
          endLine,
          hasBody: true,
          isNested: collectOnlyNestedSymbols,
        });
        addLinePrefix(declStart.line, declStart.line, endLine, declStart.start);

        if (kw !== "enum" && !(lang === "tsjs" && kw === "interface")) {
          parseBraceBlock(
            codeTokens,
            openBrace + 1,
            closeBrace,
            "container",
            lang,
            lineStarts,
            source,
            symbols,
            edits,
            collectOnlyNestedSymbols
          );
        }
        i = closeBrace + 1;
        handled = true;
      } else {
        const endStmt = semiIdx !== -1 ? semiIdx : scanStatementEnd(codeTokens, i, endIdx, lang);
        symbols.push({
          name,
          kind: kw,
          startLine: declStart.line,
          endLine: codeTokens[endStmt].line,
          hasBody: false,
          isNested: collectOnlyNestedSymbols,
        });
        i = endStmt + 1;
        handled = true;
      }
    }

    // 3b. TS `type` alias
    if (!handled && typeKwIdx !== -1) {
      const typeName = codeTokens[typeKwIdx + 1]?.text ?? "type";
      const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
      symbols.push({
        name: typeName,
        kind: "type",
        startLine: declStart.line,
        endLine: codeTokens[endStmt].line,
        hasBody: false,
        isNested: collectOnlyNestedSymbols,
      });
      i = endStmt + 1;
      handled = true;
    }

    // 3c. Explicit `function` declaration
    if (!handled && functionKwIdx !== -1) {
      let p = functionKwIdx + 1;
      if (codeTokens[p]?.kind === "punct" && codeTokens[p].text === "*") {
        p += 1;
      }
      const funcName =
        codeTokens[p]?.kind === "word"
          ? codeTokens[p].text
          : declStart.text === "export" && codeTokens[i + 1]?.text === "default"
            ? "default"
            : "anonymous";

      while (p < endIdx && !(codeTokens[p].kind === "punct" && codeTokens[p].text === "(")) {
        p += 1;
      }
      if (p < endIdx) {
        const closeP = findMatchingParen(codeTokens, p);
        const bodyOpen = findFunctionBodyBrace(codeTokens, closeP, endIdx, lang);
        if (bodyOpen !== -1) {
          const bodyClose = findMatchingBrace(codeTokens, bodyOpen);
          const endLine = codeTokens[bodyClose].line;
          symbols.push({
            name: funcName,
            kind: "function",
            startLine: declStart.line,
            endLine,
            hasBody: true,
            isNested: collectOnlyNestedSymbols,
          });
          addLinePrefix(declStart.line, declStart.line, endLine, declStart.start);
          addBodyCollapse(bodyOpen, bodyClose, "brace");
          parseBraceBlock(
            codeTokens,
            bodyOpen + 1,
            bodyClose,
            "root",
            lang,
            lineStarts,
            source,
            symbols,
            edits,
            true
          );
          i = bodyClose + 1;
          handled = true;
        }
      }
      if (!handled) {
        const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
        i = endStmt + 1;
        handled = true;
      }
    }

    // 3d. Variable / field / React const component (`=` at depth 0)
    if (!handled && eqIdx !== -1) {
      const stmtEnd = scanStatementEnd(codeTokens, i, endIdx, lang);
      // Extract variable name (immediately before `:` or `=`)
      let varName = "";
      for (let k = i; k < eqIdx; k++) {
        if (
          codeTokens[k].kind === "word" &&
          (codeTokens[k].text === "const" || codeTokens[k].text === "let" || codeTokens[k].text === "var") &&
          codeTokens[k + 1]?.kind === "word"
        ) {
          varName = codeTokens[k + 1].text;
          break;
        }
      }
      if (!varName) {
        for (let k = eqIdx - 1; k >= i; k--) {
          if (codeTokens[k].kind === "punct" && codeTokens[k].text === ":") {
            if (k - 1 >= i && codeTokens[k - 1].kind === "word") {
              varName = codeTokens[k - 1].text;
              break;
            }
          }
        }
      }
      if (!varName && eqIdx - 1 >= i && codeTokens[eqIdx - 1].kind === "word") {
        varName = codeTokens[eqIdx - 1].text;
      }

      const rhsBody = findRhsArrowOrFunction(codeTokens, eqIdx, stmtEnd);
      if (rhsBody) {
        const endLine = codeTokens[stmtEnd].line;
        if (varName) {
          symbols.push({
            name: varName,
            kind: "arrow",
            startLine: declStart.line,
            endLine,
            hasBody: true,
            isNested: collectOnlyNestedSymbols,
          });
        }
        addLinePrefix(declStart.line, declStart.line, endLine, declStart.start);
        addBodyCollapse(rhsBody.openIdx, rhsBody.closeIdx, rhsBody.kind);
        if (rhsBody.kind === "brace") {
          parseBraceBlock(
            codeTokens,
            rhsBody.openIdx + 1,
            rhsBody.closeIdx,
            "root",
            lang,
            lineStarts,
            source,
            symbols,
            edits,
            true
          );
        }
      } else if (varName && scopeKind === "root" && !collectOnlyNestedSymbols && declStart.text === "export") {
        symbols.push({
          name: varName,
          kind: "const",
          startLine: declStart.line,
          endLine: codeTokens[stmtEnd].line,
          hasBody: false,
          isNested: false,
        });
      }

      i = stmtEnd + 1;
      handled = true;
    }

    // 3e. Class/struct/record/interface method or constructor (`(` before `{` without `=` and not control keyword)
    if (
      !handled &&
      firstParenOpen !== -1 &&
      !CONTROL_KEYWORDS.has(declStart.text) &&
      (scopeKind === "container" || lang === "csharp" || lang === "brace")
    ) {
      const closeP = findMatchingParen(codeTokens, firstParenOpen);
      const bodyOpen = findFunctionBodyBrace(codeTokens, closeP, endIdx, lang);
      const methodName = getMethodNameBeforeParen(codeTokens, firstParenOpen, i);

      if (bodyOpen !== -1) {
        const bodyClose = findMatchingBrace(codeTokens, bodyOpen);
        const endLine = codeTokens[bodyClose].line;
        symbols.push({
          name: methodName,
          kind: methodName === "constructor" ? "constructor" : "method",
          startLine: declStart.line,
          endLine,
          hasBody: true,
          isNested: collectOnlyNestedSymbols,
        });
        addLinePrefix(declStart.line, declStart.line, endLine, declStart.start);
        addBodyCollapse(bodyOpen, bodyClose, "brace");
        parseBraceBlock(
          codeTokens,
          bodyOpen + 1,
          bodyClose,
          "root",
          lang,
          lineStarts,
          source,
          symbols,
          edits,
          true
        );
        i = bodyClose + 1;
        handled = true;
      } else {
        const stmtEnd = scanStatementEnd(codeTokens, i, endIdx, lang);
        if (scopeKind === "container" && !collectOnlyNestedSymbols) {
          symbols.push({
            name: methodName,
            kind: "method",
            startLine: declStart.line,
            endLine: codeTokens[stmtEnd].line,
            hasBody: false,
            isNested: false,
          });
        }
        i = stmtEnd + 1;
        handled = true;
      }
    }

    // 3f. Export default arrow function (`export default (...) => { ... }`)
    if (
      !handled &&
      declStart.text === "export" &&
      codeTokens[i + 1]?.text === "default" &&
      !collectOnlyNestedSymbols
    ) {
      const stmtEnd = scanStatementEnd(codeTokens, i, endIdx, lang);
      const rhsBody = findRhsArrowOrFunction(codeTokens, i + 1, stmtEnd);
      if (rhsBody) {
        const endLine = codeTokens[stmtEnd].line;
        symbols.push({
          name: "default",
          kind: "arrow",
          startLine: declStart.line,
          endLine,
          hasBody: true,
          isNested: false,
        });
        addLinePrefix(declStart.line, declStart.line, endLine, declStart.start);
        addBodyCollapse(rhsBody.openIdx, rhsBody.closeIdx, rhsBody.kind);
        i = stmtEnd + 1;
        handled = true;
      }
    }

    // 3g. C# properties (e.g. `public string Name { get; set; }`) or other brace blocks
    if (!handled && firstBraceIdx !== -1) {
      const closeBrace = findMatchingBrace(codeTokens, firstBraceIdx);
      if (
        scopeKind === "container" &&
        !collectOnlyNestedSymbols &&
        !CONTROL_KEYWORDS.has(declStart.text) &&
        firstBraceIdx > i &&
        codeTokens[firstBraceIdx - 1].kind === "word"
      ) {
        symbols.push({
          name: codeTokens[firstBraceIdx - 1].text,
          kind: "property",
          startLine: declStart.line,
          endLine: codeTokens[closeBrace].line,
          hasBody: true,
          isNested: false,
        });
      }
      if (collectOnlyNestedSymbols) {
        parseBraceBlock(
          codeTokens,
          firstBraceIdx + 1,
          closeBrace,
          "root",
          lang,
          lineStarts,
          source,
          symbols,
          edits,
          true
        );
      }
      i = closeBrace + 1;
      handled = true;
    }

    // 3h. Fallback statement advance (guaranteed progress)
    if (!handled) {
      const endStmt = scanStatementEnd(codeTokens, i, endIdx, lang);
      i = Math.max(i + 1, endStmt + 1);
    }
  }
}

function collectStrippedCommentEdits(
  tokens: Token[],
  lang: Language,
  source: string,
  lineStarts: number[],
  bodyEdits: SourceEdit[]
): SourceEdit[] {
  const commentEdits: SourceEdit[] = [];

  const overlapsBodyEdit = (start: number, end: number): boolean => {
    for (const be of bodyEdits) {
      if (be.isInsertion) continue;
      if (start >= be.start && end <= be.end) {
        return true;
      }
    }
    return false;
  };

  const expandFullLinesIfIsolated = (start: number, end: number): { s: number; e: number } => {
    let lineStart = start;
    while (lineStart > 0 && source[lineStart - 1] !== "\n") {
      const ch = source[lineStart - 1];
      if (ch !== " " && ch !== "\t") {
        return { s: start, e: end };
      }
      lineStart -= 1;
    }

    let lineEnd = end;
    while (lineEnd < source.length && source[lineEnd] !== "\n") {
      const ch = source[lineEnd];
      if (ch !== " " && ch !== "\t") {
        return { s: start, e: end };
      }
      lineEnd += 1;
    }
    if (lineEnd < source.length && source[lineEnd] === "\n") {
      lineEnd += 1;
    }
    return { s: lineStart, e: lineEnd };
  };

  // 1. Multi-line /* ... */ comments
  for (const tok of tokens) {
    if (tok.kind === "comment_block" && tok.endLine > tok.line) {
      if (!overlapsBodyEdit(tok.start, tok.end)) {
        const { s, e } = expandFullLinesIfIsolated(tok.start, tok.end);
        commentEdits.push({ start: s, end: e, replacement: "" });
      }
    }
  }

  // 2. C# /// <summary>...</summary> XML documentation blocks
  if (lang === "csharp") {
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.kind === "comment_line" && tok.text.startsWith("///")) {
        let endRun = idx;
        let combined = tok.text;
        while (
          endRun + 1 < tokens.length &&
          tokens[endRun + 1].kind === "comment_line" &&
          tokens[endRun + 1].text.startsWith("///") &&
          tokens[endRun + 1].line === tokens[endRun].line + 1
        ) {
          endRun += 1;
          combined += "\n" + tokens[endRun].text;
        }

        const isXmlDoc = /<\s*(?:summary|remarks|param|returns|typeparam|exception)\b/i.test(combined);
        if (isXmlDoc) {
          const runStart = tokens[idx].start;
          const runEnd = tokens[endRun].end;
          if (!overlapsBodyEdit(runStart, runEnd)) {
            const { s, e } = expandFullLinesIfIsolated(runStart, runEnd);
            commentEdits.push({ start: s, end: e, replacement: "" });
          }
        }
        idx = endRun + 1;
      } else {
        idx += 1;
      }
    }
  }

  void lineStarts;
  return commentEdits;
}

function applySourceEdits(source: string, edits: SourceEdit[]): string {
  if (edits.length === 0) {
    return source.replace(/\n{3,}/g, "\n\n").trimEnd();
  }

  // Filter out comment deletions that overlap body replacements, and sort descending by start
  const sorted = [...edits].sort((a, b) => {
    if (b.start !== a.start) return b.start - a.start;
    if (b.end !== a.end) return b.end - a.end;
    return (a.isInsertion ? 1 : 0) - (b.isInsertion ? 1 : 0);
  });

  let result = source;
  let lastAppliedStart = Number.POSITIVE_INFINITY;

  for (const edit of sorted) {
    if (edit.end > lastAppliedStart && !edit.isInsertion) {
      continue;
    }
    if (edit.isInsertion && edit.start >= lastAppliedStart) {
      // Ensure insertion before a body replacement doesn't shift wrongly (insertion is strictly at line start)
      if (edit.start > lastAppliedStart) {
        continue;
      }
    }
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
    if (!edit.isInsertion) {
      lastAppliedStart = edit.start;
    }
  }

  return result.replace(/\n{3,}/g, "\n\n").trim();
}

// ============================================================================
// Python Scanner (Indentation-based)
// ============================================================================

interface PyBlock {
  kind: "def" | "class";
  name: string;
  startLine: number;      // 1-based
  headerEndLine: number;  // 1-based
  endLine: number;        // 1-based
  indent: number;
  indentStr: string;
}

interface PyDocstringSpan {
  startLine: number; // 1-based
  endLine: number;   // 1-based
}

function measureIndent(line: string): { indent: number; indentStr: string } {
  let count = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === " ") {
      count += 1;
      i += 1;
    } else if (line[i] === "\t") {
      count += 4;
      i += 1;
    } else {
      break;
    }
  }
  return { indent: count, indentStr: line.slice(0, i) };
}

function analyzePython(lines: string[]): { blocks: PyBlock[]; docstrings: PyDocstringSpan[] } {
  const n = lines.length;
  const lineInTripleBefore = new Array<boolean>(n + 1).fill(false);
  const lineParenBefore = new Array<number>(n + 1).fill(0);
  const lineParenAfter = new Array<number>(n + 1).fill(0);
  const lineCodeEndColon = new Array<boolean>(n + 1).fill(false);

  let tripleQuote: string | null = null;
  let parenDepth = 0;

  for (let idx = 0; idx < n; idx++) {
    const lineNum = idx + 1;
    const line = lines[idx];
    lineInTripleBefore[lineNum] = tripleQuote !== null;
    lineParenBefore[lineNum] = parenDepth;

    let lastNonSpaceCodeChar = "";
    let i = 0;

    while (i < line.length) {
      const ch = line[i];

      if (tripleQuote !== null) {
        if (ch === "\\" && i + 1 < line.length) {
          i += 2;
          continue;
        }
        if (line.slice(i, i + 3) === tripleQuote) {
          tripleQuote = null;
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }

      if (ch === "#") {
        break;
      }

      if (ch === " " || ch === "\t") {
        i += 1;
        continue;
      }

      const three = line.slice(i, i + 3);
      if (three === '"""' || three === "'''") {
        tripleQuote = three;
        lastNonSpaceCodeChar = '"';
        i += 3;
        continue;
      }

      if (ch === '"' || ch === "'") {
        const q = ch;
        i += 1;
        while (i < line.length) {
          if (line[i] === "\\") {
            i += 2;
            continue;
          }
          if (line[i] === q) {
            i += 1;
            break;
          }
          i += 1;
        }
        lastNonSpaceCodeChar = q;
        continue;
      }

      if (ch === "(" || ch === "[" || ch === "{") {
        parenDepth += 1;
      } else if ((ch === ")" || ch === "]" || ch === "}") && parenDepth > 0) {
        parenDepth -= 1;
      }
      lastNonSpaceCodeChar = ch;
      i += 1;
    }

    lineParenAfter[lineNum] = parenDepth;
    lineCodeEndColon[lineNum] = lastNonSpaceCodeChar === ":" && parenDepth === 0 && tripleQuote === null;
  }

  const blocks: PyBlock[] = [];
  const docstrings: PyDocstringSpan[] = [];

  for (let lineNum = 1; lineNum <= n; lineNum++) {
    if (lineInTripleBefore[lineNum] || lineParenBefore[lineNum] > 0) {
      continue;
    }
    const line = lines[lineNum - 1];
    const trimmed = line.trim();

    // Detect standalone multi-line docstring inside a body or module header
    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const q = trimmed.slice(0, 3);
      const restFirst = trimmed.slice(3);
      const closesSameLine = restFirst.includes(q);
      if (!closesSameLine) {
        let endDoc = lineNum + 1;
        while (endDoc <= n) {
          if (lines[endDoc - 1].includes(q)) {
            break;
          }
          endDoc += 1;
        }
        docstrings.push({ startLine: lineNum, endLine: Math.min(endDoc, n) });
      }
      continue;
    }

    const defMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    const classMatch = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (!defMatch && !classMatch) {
      continue;
    }

    const { indent, indentStr } = measureIndent(line);
    const kind: "def" | "class" = defMatch ? "def" : "class";
    const name = (defMatch?.[1] ?? classMatch?.[1]) as string;

    let headerEnd = lineNum;
    while (headerEnd < n && !lineCodeEndColon[headerEnd]) {
      headerEnd += 1;
    }

    // Check for single-line suite `def foo(): return 1`
    const headerEndTrimmed = lines[headerEnd - 1].trim();
    const colonIdx = headerEndTrimmed.lastIndexOf(":");
    const hasInlineBody =
      colonIdx !== -1 && headerEndTrimmed.slice(colonIdx + 1).replace(/#.*/, "").trim().length > 0;

    let endLine = headerEnd;
    if (!hasInlineBody) {
      let scan = headerEnd + 1;
      let lastContentLine = headerEnd;
      while (scan <= n) {
        if (lineInTripleBefore[scan] || lineParenBefore[scan] > 0) {
          lastContentLine = scan;
          scan += 1;
          continue;
        }
        const scanLine = lines[scan - 1];
        const scanTrimmed = scanLine.trim();
        if (scanTrimmed === "") {
          scan += 1;
          continue;
        }
        const { indent: scanIndent } = measureIndent(scanLine);
        if (scanIndent <= indent) {
          break;
        }
        lastContentLine = scan;
        scan += 1;
      }
      endLine = lastContentLine;
    }

    blocks.push({
      kind,
      name,
      startLine: lineNum,
      headerEndLine: headerEnd,
      endLine,
      indent,
      indentStr,
    });
  }

  return { blocks, docstrings };
}

function extractPythonSkeleton(lines: string[]): string {
  const { blocks, docstrings } = analyzePython(lines);

  const prefixByLine = new Map<number, string>();
  const hiddenRanges: Array<{ start: number; end: number; placeholder: string }> = [];
  const skipLines = new Set<number>();

  for (const doc of docstrings) {
    if (doc.endLine > doc.startLine) {
      for (let ln = doc.startLine; ln <= doc.endLine; ln++) {
        skipLines.add(ln);
      }
    }
  }

  // Sort blocks by startLine so outer blocks collapse before inner nested defs
  const sortedBlocks = [...blocks].sort((a, b) => a.startLine - b.startLine);
  for (const blk of sortedBlocks) {
    // Skip if already inside an already-collapsed def
    const insideCollapsed = hiddenRanges.some(
      (r) => blk.startLine >= r.start && blk.endLine <= r.end
    );
    if (insideCollapsed) {
      continue;
    }

    prefixByLine.set(blk.startLine, `[L${blk.startLine}-L${blk.endLine}] `);

    if (blk.kind === "def") {
      const bodyLineCount = blk.endLine - blk.headerEndLine;
      if (bodyLineCount > 3) {
        const bodyIndent = `${blk.indentStr}    `;
        hiddenRanges.push({
          start: blk.headerEndLine + 1,
          end: blk.endLine,
          placeholder: `${bodyIndent}# [${bodyLineCount} lines hidden - call diet_read_symbol to read implementation]`,
        });
      }
    }
  }

  const outLines: string[] = [];
  let ln = 1;
  while (ln <= lines.length) {
    const hidden = hiddenRanges.find((r) => r.start === ln);
    if (hidden) {
      outLines.push(hidden.placeholder);
      ln = hidden.end + 1;
      continue;
    }

    if (skipLines.has(ln)) {
      ln += 1;
      continue;
    }

    const original = lines[ln - 1];
    const prefix = prefixByLine.get(ln);
    if (prefix) {
      const { indentStr } = measureIndent(original);
      outLines.push(`${indentStr}${prefix}${original.slice(indentStr.length)}`);
    } else {
      outLines.push(original);
    }
    ln += 1;
  }

  return outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ============================================================================
// Symbol Context Line Extraction (Up to 3 lines above declaration)
// ============================================================================

function isAllowedHeaderAnnotationLine(line: string, lang: Language): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }

  if (lang === "python") {
    return trimmed.startsWith("@") || trimmed.startsWith("#");
  }

  // Comments are always safe to capture above declaration
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("*/")
  ) {
    return true;
  }

  // Stop on lines ending a previous statement or opening a container
  if (trimmed.endsWith("{") || trimmed.endsWith("}") || trimmed.endsWith(";")) {
    return false;
  }

  // Decorators or C# attributes
  if (trimmed.startsWith("@") || trimmed.startsWith("[")) {
    return true;
  }

  // Multi-line decorator/attribute argument lines
  if (/^[A-Za-z0-9_"'.,\s=()[\]{}:-]+[\])]$/.test(trimmed)) {
    return true;
  }

  return false;
}

function findContextStartLine(lines: string[], declStartLine: number, lang: Language): number {
  let startLine = declStartLine;
  for (let offset = 1; offset <= 3; offset++) {
    const candidate = declStartLine - offset;
    if (candidate < 1) {
      break;
    }
    const text = lines[candidate - 1];
    if (!isAllowedHeaderAnnotationLine(text, lang)) {
      break;
    }
    startLine = candidate;
  }
  return startLine;
}

function parseFileSymbolsAndEdits(filePath: string): {
  lang: Language;
  source: string;
  lines: string[];
  symbols: SymbolSpan[];
  skeletonText: string;
} {
  const { lang, isJsx } = detectLanguage(filePath);
  const { source, lines } = readNormalizedFile(filePath);

  if (lang === "python") {
    const { blocks } = analyzePython(lines);
    const symbols: SymbolSpan[] = blocks.map((b) => {
      const nestedInsideDef = blocks.some(
        (outer) =>
          outer.kind === "def" &&
          outer !== b &&
          outer.startLine < b.startLine &&
          b.endLine <= outer.endLine
      );
      return {
        name: b.name,
        kind: b.kind,
        startLine: b.startLine,
        endLine: b.endLine,
        hasBody: true,
        isNested: nestedInsideDef,
      };
    });
    const skeletonText = extractPythonSkeleton(lines);
    return { lang, source, lines, symbols, skeletonText };
  }

  const tokens = tokenizeBraceSource(source, lang, isJsx);
  const codeTokens = tokens.filter(
    (t) => t.kind !== "comment_line" && t.kind !== "comment_block" && t.kind !== "directive"
  );
  const lineStarts = computeLineStarts(source);
  const symbols: SymbolSpan[] = [];
  const edits: SourceEdit[] = [];

  parseBraceBlock(
    codeTokens,
    0,
    codeTokens.length,
    "root",
    lang,
    lineStarts,
    source,
    symbols,
    edits,
    false
  );

  const commentEdits = collectStrippedCommentEdits(tokens, lang, source, lineStarts, edits);
  const skeletonText = applySourceEdits(source, [...edits, ...commentEdits]);

  return { lang, source, lines, symbols, skeletonText };
}

function stripCommentsFromSkeletonText(text: string): string {
  return text
    .replace(/^[ \t]*\/\/\/?.*$/gm, "")
    .replace(/^[ \t]*#.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, (match) =>
      match.includes("[") && match.includes("lines hidden") ? match : "",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function degradeFallbackSkeleton(
  skeleton: string,
  level: SkeletonDetailLevel,
  maxTokens?: number,
): string {
  if (level === 0) {
    return maxTokens !== undefined ? enforceTokenBudget(skeleton, maxTokens) : skeleton;
  }

  let current = stripCommentsFromSkeletonText(skeleton);

  if (level >= 2) {
    const lines = current.split("\n");
    const kept: string[] = [];
    let omitted = 0;
    for (const line of lines) {
      if (/^\s*(?:\[L\d+-L\d+\]\s*)?(?:private|internal)\b/.test(line)) {
        omitted++;
        continue;
      }
      kept.push(line);
    }
    current = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (omitted > 0) {
      current = `${current}\n// [${omitted} private/internal member(s) omitted]`;
    }
  }

  if (level === 3) {
    const sigLines = current
      .split("\n")
      .filter((line) => /\[L\d+-L\d+\]/.test(line) && !/^\s*(?:\[L\d+-L\d+\]\s*)?(?:private|internal)\b/.test(line));
    if (sigLines.length > 0) {
      current = `// [Compact public signatures - max_tokens budget applied]\n${sigLines.join("\n")}`;
    }
  }

  return maxTokens !== undefined ? enforceTokenBudget(current, maxTokens) : current;
}

/**
 * Extract structural AST skeleton for a source file.
 * Uses real web-tree-sitter WASM AST for C#, TS/TSX, JS, Go, and Python,
 * falling back to the legacy parser for unsupported extensions.
 * Automatically applies progressive degradation (Levels 0 -> 1 -> 2 -> 3) when `maxTokens` is set.
 */
export async function extractSkeleton(
  filePath: string,
  options?: ExtractSkeletonOptions,
): Promise<string> {
  const { source } = readNormalizedFile(filePath);
  const maxTokens = options?.maxTokens;
  const astAnalysis = await analyzeWithTreeSitter(filePath, source);

  if (astAnalysis) {
    if (options?.detailLevel !== undefined) {
      return renderAstSkeleton(astAnalysis, options.detailLevel, maxTokens);
    }

    if (maxTokens !== undefined) {
      for (const level of [0, 1, 2, 3] as const) {
        const candidate = renderAstSkeleton(astAnalysis, level);
        if (estimateTokens(candidate) <= maxTokens) {
          return candidate;
        }
      }
      return renderAstSkeleton(astAnalysis, 3, maxTokens);
    }

    return renderAstSkeleton(astAnalysis, 0);
  }

  const { skeletonText } = parseFileSymbolsAndEdits(filePath);
  if (options?.detailLevel !== undefined) {
    return degradeFallbackSkeleton(skeletonText, options.detailLevel, maxTokens);
  }
  if (maxTokens !== undefined) {
    for (const level of [0, 1, 2, 3] as const) {
      const candidate = degradeFallbackSkeleton(skeletonText, level);
      if (estimateTokens(candidate) <= maxTokens) {
        return candidate;
      }
    }
    return degradeFallbackSkeleton(skeletonText, 3, maxTokens);
  }

  return skeletonText;
}

/**
 * Extract symbol spans from a source file via Tree-sitter AST (or legacy fallback).
 */
export async function extractFileSymbols(filePath: string): Promise<SymbolRangeInfo[]> {
  const { source } = readNormalizedFile(filePath);
  const astAnalysis = await analyzeWithTreeSitter(filePath, source);
  if (astAnalysis) {
    return astAnalysis.symbols.map((s) => ({
      name: s.name,
      qualifiedName: s.qualifiedName,
      kind: s.kind,
      startLine: s.startLine,
      endLine: s.endLine,
      visibility: s.visibility,
      isContainer: s.isContainer,
    }));
  }

  const { symbols } = parseFileSymbolsAndEdits(filePath);
  return symbols.map((s) => ({
    name: s.name,
    kind: s.kind,
    startLine: s.startLine,
    endLine: s.endLine,
    isContainer: CONTAINER_KEYWORDS.has(s.kind),
  }));
}

function findAstSymbolMatch(
  symbols: AstSymbolInfo[],
  symbolName: string,
): AstSymbolInfo | undefined {
  const topOrMember = symbols.filter((s) => !s.isNested);
  const nested = symbols.filter((s) => s.isNested);
  const targetLower = symbolName.toLowerCase();

  const matchList = (
    list: AstSymbolInfo[],
    exact: boolean,
    byQualified: boolean,
  ): AstSymbolInfo | undefined => {
    const candidates = list.filter((s) => {
      const candidateName = byQualified ? (s.qualifiedName ?? s.name) : s.name;
      return exact
        ? candidateName === symbolName
        : candidateName.toLowerCase() === targetLower;
    });
    if (candidates.length === 0) return undefined;
    return candidates.find((c) => c.hasBody) ?? candidates[0];
  };

  return (
    matchList(topOrMember, true, true) ??
    matchList(topOrMember, true, false) ??
    matchList(nested, true, true) ??
    matchList(nested, true, false) ??
    matchList(topOrMember, false, true) ??
    matchList(topOrMember, false, false) ??
    matchList(nested, false, true) ??
    matchList(nested, false, false)
  );
}

export async function extractSymbol(
  filePath: string,
  symbolName: string,
): Promise<string> {
  const { source, lines } = readNormalizedFile(filePath);
  const astAnalysis = await analyzeWithTreeSitter(filePath, source);

  if (astAnalysis) {
    const match = findAstSymbolMatch(astAnalysis.symbols, symbolName);
    if (!match) {
      const available = Array.from(
        new Set(astAnalysis.symbols.map((s) => s.name)),
      ).filter(Boolean);
      const listText = available.length > 0 ? available.join(", ") : "(none detected)";
      throw new Error(
        `Symbol '${symbolName}' not found in ${filePath}. Detected symbols: ${listText}`,
      );
    }

    const contextLang: Language =
      astAnalysis.langId === "python"
        ? "python"
        : astAnalysis.langId === "c_sharp"
          ? "csharp"
          : astAnalysis.langId === "go"
            ? "brace"
            : "tsjs";
    const startLine = findContextStartLine(
      astAnalysis.lines,
      match.startLine,
      contextLang,
    );
    const endLine = Math.min(
      astAnalysis.lines.length,
      Math.max(startLine, match.endLine),
    );

    const numbered: string[] = [];
    for (let ln = startLine; ln <= endLine; ln++) {
      numbered.push(`${ln}: ${astAnalysis.lines[ln - 1]}`);
    }
    return numbered.join("\n");
  }

  const { lang, symbols } = parseFileSymbolsAndEdits(filePath);

  const topOrMember = symbols.filter((s) => !s.isNested);
  const nested = symbols.filter((s) => s.isNested);

  const findMatch = (list: SymbolSpan[], exact: boolean): SymbolSpan | undefined => {
    const targetLower = symbolName.toLowerCase();
    const candidates = list.filter((s) =>
      exact ? s.name === symbolName : s.name.toLowerCase() === targetLower
    );
    if (candidates.length === 0) {
      return undefined;
    }
    // Prefer implementations with bodies over bodyless declarations/overloads
    return candidates.find((c) => c.hasBody) ?? candidates[0];
  };

  const match =
    findMatch(topOrMember, true) ??
    findMatch(nested, true) ??
    findMatch(topOrMember, false) ??
    findMatch(nested, false);

  if (!match) {
    const available = Array.from(new Set(symbols.map((s) => s.name))).filter(Boolean);
    const listText = available.length > 0 ? available.join(", ") : "(none detected)";
    throw new Error(
      `Symbol '${symbolName}' not found in ${filePath}. Detected symbols: ${listText}`
    );
  }

  const startLine = findContextStartLine(lines, match.startLine, lang);
  const endLine = Math.min(lines.length, Math.max(startLine, match.endLine));

  const numbered: string[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    numbered.push(`${ln}: ${lines[ln - 1]}`);
  }

  return numbered.join("\n");
}
