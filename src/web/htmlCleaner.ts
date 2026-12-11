import { estimateTokens } from "../core/telemetry.js";

export const DEFAULT_WEB_MAX_TOKENS = 2000;
export const MIN_WEB_MAX_TOKENS = 200;
export const MAX_WEB_MAX_TOKENS = 8000;

export interface ExtractContentOptions {
  body: string;
  contentType: string;
  url: string;
  focusQuery?: string;
  maxTokens?: number;
}

export interface ExtractContentResult {
  title: string;
  markdown: string;
  truncated: boolean;
  omittedSections: string[];
}

interface HtmlNode {
  type: "element" | "text";
  tag?: string;
  attrs?: Record<string, string>;
  children?: HtmlNode[];
  text?: string;
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);

const STRIPPED_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "iframe",
  "nav",
  "header",
  "footer",
  "aside",
  "form",
  "template",
  "button",
  "dialog",
  "select",
  "textarea",
  "head",
]);

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

const BOILERPLATE_ATTR_RE =
  /cookie|consent|gdpr|onetrust|banner|sidebar|side-bar|sidenav|advert|ad-slot|adsense|promo|newsletter|subscribe|popup|modal/i;

const BOILERPLATE_ROLES = new Set([
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "search",
  "dialog",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "...",
  copy: "©",
  reg: "®",
  trade: "™",
  rarr: "→",
  larr: "←",
  bull: "•",
  middot: "·",
  laquo: "«",
  raquo: "»",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g,
    (full, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const cp = Number.parseInt(entity.slice(2), 16);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return full;
      }
      if (entity.startsWith("#")) {
        const cp = Number.parseInt(entity.slice(1), 10);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return full;
      }
      const mapped = NAMED_ENTITIES[entity.toLowerCase()];
      return mapped !== undefined ? mapped : full;
    },
  );
}

function parseAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrString)) !== null) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeHtmlEntities(val);
  }
  return attrs;
}

function parseHtmlTree(html: string): HtmlNode {
  const root: HtmlNode = { type: "element", tag: "root", attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  const len = html.length;
  let pos = 0;

  const current = () => stack[stack.length - 1];

  const pushText = (text: string) => {
    if (!text) return;
    current().children!.push({ type: "text", text });
  };

  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) {
      pushText(html.slice(pos));
      break;
    }

    if (lt > pos) {
      pushText(html.slice(pos, lt));
    }

    // Comment <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      pos = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // Doctype or processing instruction
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const gt = html.indexOf(">", lt + 2);
      pos = gt === -1 ? len : gt + 1;
      continue;
    }

    // Find closing '>' respecting quotes inside attributes
    let gt = -1;
    let quote: string | null = null;
    for (let i = lt + 1; i < len; i++) {
      const ch = html[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = i;
        break;
      }
    }

    if (gt === -1) {
      pushText(html.slice(lt));
      break;
    }

    const rawTag = html.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (!rawTag) {
      continue;
    }

    // Closing tag
    if (rawTag.startsWith("/")) {
      const tagName = rawTag.slice(1).trim().toLowerCase().split(/\s+/)[0];
      if (!tagName) continue;
      for (let idx = stack.length - 1; idx >= 1; idx--) {
        if (stack[idx].tag === tagName) {
          stack.length = idx;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const cleanTagBody = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceMatch = cleanTagBody.match(/^([a-zA-Z0-9:-]+)([\s\S]*)$/);
    if (!spaceMatch) {
      continue;
    }

    const tagName = spaceMatch[1].toLowerCase();
    const attrStr = spaceMatch[2] ?? "";
    const attrs = attrStr.trim() ? parseAttributes(attrStr) : {};

    // Auto-close <p> on block tags, and <li> on sibling <li>
    if (BLOCK_TAGS.has(tagName) && current().tag === "p") {
      stack.pop();
    }
    if (tagName === "li" && current().tag === "li") {
      stack.pop();
    }

    const node: HtmlNode = {
      type: "element",
      tag: tagName,
      attrs,
      children: [],
    };
    current().children!.push(node);

    if (RAW_TEXT_TAGS.has(tagName)) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, "i");
      const rest = html.slice(pos);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch) {
        pos += closeMatch.index + closeMatch[0].length;
      } else {
        pos = len;
      }
      continue;
    }

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(node);
    }
  }

  return root;
}

function getPlainText(node: HtmlNode): string {
  if (node.type === "text") {
    return decodeHtmlEntities(node.text ?? "");
  }
  if (!node.children || node.children.length === 0) {
    return "";
  }
  return node.children.map(getPlainText).join(" ");
}

function findFirstByTag(node: HtmlNode, targetTag: string): HtmlNode | null {
  if (node.type === "element" && node.tag === targetTag) {
    return node;
  }
  for (const child of node.children ?? []) {
    const found = findFirstByTag(child, targetTag);
    if (found) return found;
  }
  return null;
}

function isBoilerplateNode(node: HtmlNode): boolean {
  if (node.type !== "element") return false;
  const tag = node.tag ?? "";
  if (STRIPPED_TAGS.has(tag)) {
    return true;
  }

  const attrs = node.attrs ?? {};
  if (Object.hasOwn(attrs, "hidden") || attrs["aria-hidden"] === "true") {
    return true;
  }
  if (attrs.role && BOILERPLATE_ROLES.has(attrs.role.toLowerCase())) {
    return true;
  }

  const classAndId = `${attrs.id ?? ""} ${attrs.class ?? ""}`.trim();
  if (classAndId && BOILERPLATE_ATTR_RE.test(classAndId)) {
    return true;
  }

  return false;
}

function stripBoilerplate(node: HtmlNode): HtmlNode | null {
  if (node.type === "text") {
    return node;
  }
  if (isBoilerplateNode(node)) {
    return null;
  }
  const cleanChildren: HtmlNode[] = [];
  for (const child of node.children ?? []) {
    const cleaned = stripBoilerplate(child);
    if (cleaned) {
      cleanChildren.push(cleaned);
    }
  }
  return {
    ...node,
    children: cleanChildren,
  };
}

function collectByTag(node: HtmlNode, targetTag: string, out: HtmlNode[]): void {
  if (node.type === "element" && node.tag === targetTag) {
    out.push(node);
  }
  for (const child of node.children ?? []) {
    collectByTag(child, targetTag, out);
  }
}

function selectContentRoot(cleanTree: HtmlNode): HtmlNode {
  const mains: HtmlNode[] = [];
  collectByTag(cleanTree, "main", mains);
  if (mains.length > 0) {
    const bestMain = mains.sort(
      (a, b) => getPlainText(b).trim().length - getPlainText(a).trim().length,
    )[0];
    if (getPlainText(bestMain).trim().length >= 200) {
      return bestMain;
    }
  }

  const articles: HtmlNode[] = [];
  collectByTag(cleanTree, "article", articles);
  if (articles.length > 0) {
    const bestArticle = articles.sort(
      (a, b) => getPlainText(b).trim().length - getPlainText(a).trim().length,
    )[0];
    if (getPlainText(bestArticle).trim().length >= 200) {
      return bestArticle;
    }
  }

  const body = findFirstByTag(cleanTree, "body");
  return body ?? cleanTree;
}

function getRawText(node: HtmlNode): string {
  if (node.type === "text") {
    return decodeHtmlEntities(node.text ?? "");
  }
  if (node.tag === "br") {
    return "\n";
  }
  return (node.children ?? []).map(getRawText).join("");
}

function detectCodeLanguage(preNode: HtmlNode): string {
  const candidates: string[] = [];
  if (preNode.attrs?.class) candidates.push(preNode.attrs.class);
  for (const child of preNode.children ?? []) {
    if (child.type === "element" && child.tag === "code" && child.attrs?.class) {
      candidates.push(child.attrs.class);
    }
  }
  for (const cls of candidates) {
    const m = cls.match(/(?:language-|lang-|highlight-)([a-zA-Z0-9_+#.-]+)/i);
    if (m) {
      return m[1].toLowerCase();
    }
  }
  return "";
}

function renderInline(node: HtmlNode): string {
  if (node.type === "text") {
    return decodeHtmlEntities(node.text ?? "").replace(/\s+/g, " ");
  }

  const tag = node.tag ?? "";
  if (tag === "br") {
    return "\n";
  }
  if (tag === "img") {
    return "";
  }
  if (tag === "code") {
    const codeText = getRawText(node).replace(/\s+/g, " ").trim();
    if (!codeText) return "";
    return codeText.includes("`") ? `\`\` ${codeText} \`\`` : `\`${codeText}\``;
  }

  const inner = (node.children ?? []).map(renderInline).join("");
  if ((tag === "strong" || tag === "b") && inner.trim()) {
    return `**${inner.trim()}**`;
  }
  return inner;
}

function renderTable(tableNode: HtmlNode): string {
  const rows: HtmlNode[] = [];
  collectByTag(tableNode, "tr", rows);
  if (rows.length === 0) {
    return "";
  }

  const matrix: string[][] = [];
  for (const row of rows) {
    const cells: string[] = [];
    for (const child of row.children ?? []) {
      if (child.type === "element" && (child.tag === "th" || child.tag === "td")) {
        const text = renderInline(child).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
        cells.push(text);
      }
    }
    if (cells.length > 0) {
      matrix.push(cells);
    }
  }

  if (matrix.length === 0) {
    return "";
  }

  const colCount = Math.max(...matrix.map((r) => r.length));
  const padRow = (r: string[]) => {
    const padded = [...r];
    while (padded.length < colCount) padded.push("");
    return `| ${padded.join(" | ")} |`;
  };

  const lines: string[] = [
    padRow(matrix[0]),
    `| ${new Array(colCount).fill("---").join(" | ")} |`,
    ...matrix.slice(1).map(padRow),
  ];
  return `\n\n${lines.join("\n")}\n\n`;
}

function renderList(listNode: HtmlNode, ordered: boolean, depth: number): string {
  const indent = "  ".repeat(depth);
  const items: string[] = [];
  let counter = 1;

  for (const child of listNode.children ?? []) {
    if (child.type !== "element" || child.tag !== "li") {
      continue;
    }

    const inlineParts: string[] = [];
    const nestedParts: string[] = [];

    for (const liChild of child.children ?? []) {
      if (liChild.type === "element" && (liChild.tag === "ul" || liChild.tag === "ol")) {
        nestedParts.push(renderList(liChild, liChild.tag === "ol", depth + 1));
      } else {
        inlineParts.push(renderBlocks(liChild, depth + 1));
      }
    }

    const bullet = ordered ? `${counter}.` : "-";
    counter += 1;
    const lineText = inlineParts.join(" ").replace(/\s+/g, " ").trim();
    if (lineText) {
      items.push(`${indent}${bullet} ${lineText}`);
    }
    for (const nested of nestedParts) {
      if (nested.trim()) {
        items.push(nested.replace(/^\n+|\n+$/g, ""));
      }
    }
  }

  if (items.length === 0) {
    return "";
  }
  return `\n\n${items.join("\n")}\n\n`;
}

function renderBlocks(node: HtmlNode, listDepth = 0): string {
  if (node.type === "text") {
    return decodeHtmlEntities(node.text ?? "").replace(/[ \t\r\n]+/g, " ");
  }

  const tag = node.tag ?? "";

  if (tag === "br") {
    return "\n";
  }
  if (tag === "hr") {
    return "\n\n---\n\n";
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number.parseInt(tag[1], 10);
    const headingText = (node.children ?? [])
      .map(renderInline)
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (!headingText) return "";
    return `\n\n${"#".repeat(level)} ${headingText}\n\n`;
  }

  if (tag === "pre") {
    const lang = detectCodeLanguage(node);
    const rawCode = getRawText(node).replace(/^\n+|\n+$/g, "");
    if (!rawCode.trim()) return "";
    return `\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
  }

  if (tag === "code") {
    return renderInline(node);
  }

  if (tag === "ul") {
    return renderList(node, false, listDepth);
  }
  if (tag === "ol") {
    return renderList(node, true, listDepth);
  }

  if (tag === "table") {
    return renderTable(node);
  }

  if (tag === "blockquote") {
    const inner = (node.children ?? []).map((c) => renderBlocks(c, listDepth)).join("").trim();
    if (!inner) return "";
    const quoted = inner
      .split("\n")
      .map((line) => (line.trim() ? `> ${line.trim()}` : ">"))
      .join("\n");
    return `\n\n${quoted}\n\n`;
  }

  if (tag === "p") {
    const inner = (node.children ?? [])
      .map((c) => renderBlocks(c, listDepth))
      .join("")
      .replace(/[ \t]+/g, " ")
      .trim();
    if (!inner) return "";
    return `\n\n${inner}\n\n`;
  }

  const inner = (node.children ?? []).map((c) => renderBlocks(c, listDepth)).join("");
  if (BLOCK_TAGS.has(tag)) {
    return `\n\n${inner}\n\n`;
  }
  return inner;
}

function normalizeMarkdownWhitespace(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let blankRun = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      blankRun = 0;
      out.push(rawLine);
      continue;
    }

    if (inFence) {
      out.push(rawLine);
      continue;
    }

    if (trimmed.length === 0) {
      blankRun += 1;
      if (blankRun <= 1) {
        out.push("");
      }
    } else {
      blankRun = 0;
      out.push(trimmed);
    }
  }

  return out.join("\n").trim();
}

function compactJsonValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.length > 300) {
      return `${value.slice(0, 297)}...`;
    }
    return value;
  }

  if (Array.isArray(value)) {
    if (depth >= 6) {
      return `[Array(${value.length})]`;
    }
    const previewCount = value.length > 5 ? 3 : value.length;
    const items = value
      .slice(0, previewCount)
      .map((item) => compactJsonValue(item, depth + 1));
    if (value.length > 5) {
      items.push(`... +${value.length - 3} more items`);
    }
    return items;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  if (depth >= 6) {
    return `[Object(${entries.length} keys)]`;
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of entries.slice(0, 50)) {
    result[k] = compactJsonValue(v, depth + 1);
  }
  if (entries.length > 50) {
    result["..."] = `+${entries.length - 50} more keys`;
  }
  return result;
}

interface MarkdownSection {
  heading: string | null;
  text: string;
}

function splitMarkdownSections(markdown: string): MarkdownSection[] {
  const lines = markdown.split("\n");
  const sections: MarkdownSection[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      currentLines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const chunk = currentLines.join("\n").trim();
        if (chunk || currentHeading) {
          sections.push({
            heading: currentHeading,
            text: chunk,
          });
        }
        currentHeading = headingMatch[2].trim();
        currentLines = [line];
        continue;
      }
    }

    currentLines.push(line);
  }

  const tail = currentLines.join("\n").trim();
  if (tail || currentHeading) {
    sections.push({
      heading: currentHeading,
      text: tail,
    });
  }

  return sections.length > 0 ? sections : [{ heading: null, text: markdown }];
}

function scoreSection(section: MarkdownSection, terms: string[]): number {
  const headingLower = (section.heading ?? "").toLowerCase();
  const bodyLower = section.text.toLowerCase();
  let score = 0;

  for (const term of terms) {
    if (headingLower.includes(term)) {
      score += 3;
    }
    let idx = 0;
    let bodyHits = 0;
    while (bodyHits < 5) {
      const found = bodyLower.indexOf(term, idx);
      if (found === -1) break;
      bodyHits += 1;
      idx = found + term.length;
    }
    score += bodyHits;
  }
  return score;
}

function filterByFocusQuery(
  sections: MarkdownSection[],
  focusQuery: string,
): { sections: MarkdownSection[]; noMatchNote?: string } {
  const rawTerms = focusQuery
    .toLowerCase()
    .split(/[\s,.;:/\\|()[\]{}"']+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const longTerms = rawTerms.filter((t) => t.length >= 2);
  const terms = longTerms.length > 0 ? longTerms : rawTerms;
  if (terms.length === 0) {
    return { sections };
  }

  const matched = sections.filter((s) => scoreSection(s, terms) > 0);
  if (matched.length === 0) {
    return {
      sections,
      noMatchNote: `_[No sections matched focusQuery "${focusQuery.trim()}"; showing full document]_`,
    };
  }
  return { sections: matched };
}

function closeUnclosedFence(text: string): string {
  let fences = 0;
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("```")) {
      fences += 1;
    }
  }
  return fences % 2 === 1 ? `${text}\n\`\`\`` : text;
}

function applyTokenBudget(
  sections: MarkdownSection[],
  maxTokens: number,
  prefixNote?: string,
): { markdown: string; truncated: boolean; omittedSections: string[] } {
  const budget = Math.min(
    MAX_WEB_MAX_TOKENS,
    Math.max(MIN_WEB_MAX_TOKENS, Math.round(maxTokens)),
  );
  const reservedSuffixTokens = 80;
  const effectiveBudget = Math.max(120, budget - reservedSuffixTokens);

  const keptParts: string[] = [];
  if (prefixNote) {
    keptParts.push(prefixNote);
  }

  let cutIndex = sections.length;
  for (let i = 0; i < sections.length; i++) {
    const candidateText = sections[i].text.trim();
    if (!candidateText) continue;

    const nextJoined = [...keptParts, candidateText].join("\n\n");
    if (estimateTokens(nextJoined) <= effectiveBudget) {
      keptParts.push(candidateText);
    } else {
      if (keptParts.length === (prefixNote ? 1 : 0)) {
        const remainingChars = Math.max(200, effectiveBudget * 4);
        const sliced = closeUnclosedFence(
          candidateText.slice(0, remainingChars).trimEnd(),
        );
        keptParts.push(sliced);
        cutIndex = i + 1;
      } else {
        cutIndex = i;
      }
      break;
    }
  }

  const omittedSections: string[] = [];
  if (cutIndex < sections.length) {
    for (let i = cutIndex; i < sections.length; i++) {
      if (sections[i].heading) {
        omittedSections.push(sections[i].heading!);
      }
    }
  }

  const wasTruncated =
    cutIndex < sections.length ||
    (keptParts.length > 0 &&
      sections.length === 1 &&
      keptParts[keptParts.length - 1].length < sections[0].text.trim().length);

  if (!wasTruncated) {
    return {
      markdown: keptParts.join("\n\n").trim(),
      truncated: false,
      omittedSections: [],
    };
  }

  const shownOmitted = omittedSections.slice(0, 30);
  const extraCount = omittedSections.length - shownOmitted.length;
  const suffix =
    shownOmitted.length > 0
      ? `[Omitted sections: ${shownOmitted.join(", ")}${extraCount > 0 ? `, ... +${extraCount} more` : ""}]`
      : `[Truncated to ${budget} tokens]`;

  return {
    markdown: `${keptParts.join("\n\n").trim()}\n\n${suffix}`.trim(),
    truncated: true,
    omittedSections,
  };
}

/**
 * Strip HTML boilerplate, extract main/article content into compact Markdown,
 * optionally filter by focusQuery, and enforce a strict maxTokens budget.
 */
export function extractContent(options: ExtractContentOptions): ExtractContentResult {
  const mime = options.contentType.split(";")[0].trim().toLowerCase();
  const maxTokens = options.maxTokens ?? DEFAULT_WEB_MAX_TOKENS;

  let title = options.url;
  let rawMarkdown = "";

  if (mime === "application/json" || mime.endsWith("+json")) {
    try {
      const parsed: unknown = JSON.parse(options.body);
      const compacted = compactJsonValue(parsed, 0);
      rawMarkdown = `\`\`\`json\n${JSON.stringify(compacted, null, 2)}\n\`\`\``;
    } catch {
      rawMarkdown = normalizeMarkdownWhitespace(options.body);
    }
  } else if (mime === "text/plain" || mime === "text/markdown") {
    rawMarkdown = normalizeMarkdownWhitespace(options.body);
  } else if (
    (mime === "application/xml" || mime === "text/xml" || mime.endsWith("+xml")) &&
    mime !== "application/xhtml+xml"
  ) {
    const cleanedXml = options.body
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    rawMarkdown = decodeHtmlEntities(cleanedXml);
  } else {
    // HTML / XHTML
    const tree = parseHtmlTree(options.body);
    const titleNode = findFirstByTag(tree, "title");
    if (titleNode) {
      const parsedTitle = getPlainText(titleNode).replace(/\s+/g, " ").trim();
      if (parsedTitle) {
        title = parsedTitle;
      }
    }

    const cleanedTree = stripBoilerplate(tree) ?? tree;
    const contentRoot = selectContentRoot(cleanedTree);
    rawMarkdown = normalizeMarkdownWhitespace(renderBlocks(contentRoot));
    if (title && title !== options.url && !rawMarkdown.startsWith("# ")) {
      rawMarkdown = `# ${title}\n\n${rawMarkdown}`.trim();
    }
  }

  let sections = splitMarkdownSections(rawMarkdown);
  let noMatchNote: string | undefined;
  if (options.focusQuery && options.focusQuery.trim()) {
    const focused = filterByFocusQuery(sections, options.focusQuery);
    sections = focused.sections;
    noMatchNote = focused.noMatchNote;
  }

  const budgeted = applyTokenBudget(sections, maxTokens, noMatchNote);
  return {
    title,
    markdown: budgeted.markdown,
    truncated: budgeted.truncated,
    omittedSections: budgeted.omittedSections,
  };
}
