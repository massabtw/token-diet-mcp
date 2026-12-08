import type { Node } from "web-tree-sitter";
import { estimateTokens } from "./telemetry.js";
import { type TreeSitterLanguageId, withTreeSitterAst } from "./treeSitterLoader.js";

export type SkeletonDetailLevel = 0 | 1 | 2 | 3;

export type SymbolVisibility = "public" | "protected" | "private" | "internal";

export interface AstBodyRange {
  startIndex: number;
  endIndex: number;
  startLine: number;
  endLine: number;
  lineCount: number;
  kind: "block" | "arrow" | "python_block";
  indent: string;
}

export interface AstSymbolInfo {
  name: string;
  qualifiedName?: string;
  kind: string;
  visibility: SymbolVisibility;
  startLine: number; // 1-based, including attributes/decorators
  signatureLineNum: number; // 1-based line where [Lstart-Lend] prefix is inserted
  endLine: number; // 1-based inclusive
  startIndex: number; // byte/char index of full declaration (including decorators/attributes)
  endIndex: number;
  signatureStartIndex: number; // char index of signature line start (after indent)
  hasBody: boolean;
  isNested: boolean;
  isContainer: boolean;
  signatureLine: string;
  containerQualifiedName?: string;
  bodyRange?: AstBodyRange;
}

export interface AstCommentSpan {
  startIndex: number;
  endIndex: number;
  startLine: number;
  endLine: number;
  isDocComment: boolean;
  isMultiline: boolean;
}

export interface AstMemberSpan {
  startIndex: number;
  endIndex: number;
  startLine: number;
  endLine: number;
  visibility: SymbolVisibility;
  kind: string;
}

export interface AstAnalysisResult {
  langId: TreeSitterLanguageId;
  source: string;
  lines: string[];
  symbols: AstSymbolInfo[];
  comments: AstCommentSpan[];
  privateOrInternalSpans: AstMemberSpan[];
}

interface SourceEdit {
  start: number;
  end: number;
  replacement: string;
  isInsertion?: boolean;
}

function computeLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function getLineIndent(lines: string[], lineNum: number): string {
  const line = lines[lineNum - 1] ?? "";
  const match = /^[ \t]*/.exec(line);
  return match ? match[0] : "";
}

function getSignatureStartIndex(
  source: string,
  lineStarts: number[],
  lines: string[],
  lineNum: number,
): number {
  const lineStart = lineStarts[lineNum - 1] ?? 0;
  const indent = getLineIndent(lines, lineNum);
  return Math.min(source.length, lineStart + indent.length);
}

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractCompactSignature(
  source: string,
  startIndex: number,
  bodyStartIndex?: number,
  maxEndIndex?: number,
): string {
  const end = bodyStartIndex ?? maxEndIndex ?? source.length;
  const rawSlice = source.slice(startIndex, Math.max(startIndex, end));
  let cleaned = compactWhitespace(rawSlice);
  if (cleaned.endsWith("{")) {
    cleaned = cleaned.slice(0, -1).trim();
  }
  if (cleaned.endsWith("=>")) {
    cleaned = `${cleaned} ...`;
  }
  return cleaned;
}

function applySourceEdits(source: string, rawEdits: SourceEdit[]): string {
  const replacements = rawEdits.filter((e) => !e.isInsertion && e.end > e.start);
  const insertions = rawEdits.filter((e) => e.isInsertion || e.end === e.start);

  replacements.sort((a, b) => a.start - b.start || b.end - a.end);

  const acceptedReplacements: SourceEdit[] = [];
  let cursorEnd = -1;
  for (const edit of replacements) {
    if (edit.start >= cursorEnd) {
      acceptedReplacements.push(edit);
      cursorEnd = edit.end;
    }
  }

  const acceptedInsertions = insertions.filter((ins) => {
    for (const rep of acceptedReplacements) {
      if (ins.start > rep.start && ins.start < rep.end) {
        return false;
      }
    }
    return true;
  });

  const merged = [...acceptedReplacements, ...acceptedInsertions].sort((a, b) => {
    if (a.start !== b.start) {
      return a.start - b.start;
    }
    const aIns = a.isInsertion || a.end === a.start ? 0 : 1;
    const bIns = b.isInsertion || b.end === b.start ? 0 : 1;
    return aIns - bIns;
  });

  const parts: string[] = [];
  let pos = 0;
  for (const edit of merged) {
    if (edit.start < pos) {
      continue;
    }
    parts.push(source.slice(pos, edit.start));
    parts.push(edit.replacement);
    pos = edit.end;
  }
  parts.push(source.slice(pos));
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function makeCommentPlaceholder(langId: TreeSitterLanguageId, lineCount: number): string {
  return langId === "python"
    ? `# [${lineCount} comment lines hidden]`
    : `/* [${lineCount} comment lines hidden] */`;
}

function makeBodyPlaceholder(
  langId: TreeSitterLanguageId,
  body: AstBodyRange,
): string {
  if (langId === "python") {
    return `${body.indent}    # [${body.lineCount} lines hidden - call diet_read_symbol to read implementation]`;
  }
  if (body.kind === "arrow") {
    return `=> /* [${body.lineCount} lines hidden - call diet_read_symbol to read implementation] */;`;
  }
  return `{ /* [${body.lineCount} lines hidden - call diet_read_symbol to read implementation] */ }`;
}

// ============================================================================
// C# AST Extraction
// ============================================================================

const CS_CONTAINER_TYPES = new Set([
  "namespace_declaration",
  "file_scoped_namespace_declaration",
  "class_declaration",
  "struct_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
  "record_struct_declaration",
]);

const CS_MODIFIER_VISIBILITY = new Set(["public", "protected", "private", "internal", "file"]);

function getCSharpVisibility(node: Node, parentType: string | null): SymbolVisibility {
  let hasPublic = false;
  let hasProtected = false;
  let hasPrivate = false;
  let hasInternal = false;

  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child || child.type !== "modifier") {
      continue;
    }
    const text = child.text;
    if (text === "public") hasPublic = true;
    else if (text === "protected") hasProtected = true;
    else if (text === "private" || text === "file") hasPrivate = true;
    else if (text === "internal") hasInternal = true;
  }

  if (hasPublic) return "public";
  if (hasProtected && hasInternal) return "protected";
  if (hasPrivate && hasProtected) return "private";
  if (hasPrivate) return "private";
  if (hasProtected) return "protected";
  if (hasInternal) return "internal";

  if (parentType === "interface_declaration") {
    return "public";
  }
  if (
    parentType === "class_declaration" ||
    parentType === "struct_declaration" ||
    parentType === "record_declaration" ||
    parentType === "record_struct_declaration"
  ) {
    return "private";
  }
  return "internal";
}

function findCSharpSignatureLine(node: Node): number {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (child.type === "attribute_list" || child.type === "comment") {
      continue;
    }
    return child.startPosition.row + 1;
  }
  return node.startPosition.row + 1;
}

function getCSharpFieldName(node: Node): string | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    if (child.type === "variable_declaration") {
      for (let j = 0; j < child.namedChildCount; j++) {
        const decl = child.namedChild(j);
        if (decl?.type === "variable_declarator") {
          const nameNode = decl.childForFieldName("name") ?? decl.namedChild(0);
          if (nameNode) {
            return nameNode.text;
          }
        }
      }
    }
  }
  return null;
}

function extractCSharpAst(
  root: Node,
  source: string,
  lines: string[],
  lineStarts: number[],
): {
  symbols: AstSymbolInfo[];
  comments: AstCommentSpan[];
  privateOrInternalSpans: AstMemberSpan[];
} {
  const symbols: AstSymbolInfo[] = [];
  const comments: AstCommentSpan[] = [];
  const privateOrInternalSpans: AstMemberSpan[] = [];

  const visit = (
    node: Node,
    parentContainerType: string | null,
    containerStack: string[],
    insideCallable: boolean,
  ): void => {
    if (node.type === "comment") {
      const text = node.text;
      comments.push({
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        isDocComment: text.startsWith("///") || text.startsWith("/**"),
        isMultiline: node.endPosition.row > node.startPosition.row,
      });
      return;
    }

    if (CS_CONTAINER_TYPES.has(node.type)) {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const visibility =
        node.type === "namespace_declaration" || node.type === "file_scoped_namespace_declaration"
          ? "public"
          : getCSharpVisibility(node, parentContainerType);
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const sigLineNum = findCSharpSignatureLine(node);
      const sigStartIdx = getSignatureStartIndex(source, lineStarts, lines, sigLineNum);
      const bodyNode = node.childForFieldName("body");

      const qualifiedName =
        name && containerStack.length > 0 && node.type !== "namespace_declaration" && node.type !== "file_scoped_namespace_declaration"
          ? `${containerStack[containerStack.length - 1]}.${name}`
          : name;

      if (name && node.type !== "namespace_declaration" && node.type !== "file_scoped_namespace_declaration") {
        symbols.push({
          name,
          qualifiedName,
          kind: node.type.replace("_declaration", "").replace("_struct", " struct"),
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable,
          isContainer: true,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyNode?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: containerStack[containerStack.length - 1],
        });

        if (visibility === "private" || visibility === "internal") {
          if (parentContainerType !== null) {
            privateOrInternalSpans.push({
              startIndex: node.startIndex,
              endIndex: node.endIndex,
              startLine,
              endLine,
              visibility,
              kind: node.type,
            });
          }
        }
      }

      const nextStack =
        name && node.type !== "namespace_declaration" && node.type !== "file_scoped_namespace_declaration"
          ? [...containerStack, name]
          : containerStack;

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, node.type, nextStack, insideCallable);
        }
      }
      return;
    }

    if (
      node.type === "method_declaration" ||
      node.type === "constructor_declaration" ||
      node.type === "destructor_declaration" ||
      node.type === "operator_declaration" ||
      node.type === "conversion_operator_declaration" ||
      node.type === "local_function_statement"
    ) {
      const nameNode = node.childForFieldName("name");
      const name =
        nameNode?.text ??
        (node.type === "constructor_declaration"
          ? containerStack[containerStack.length - 1] ?? ""
          : "");
      const visibility =
        node.type === "local_function_statement"
          ? "private"
          : getCSharpVisibility(node, parentContainerType);
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const sigLineNum = findCSharpSignatureLine(node);
      const sigStartIdx = getSignatureStartIndex(source, lineStarts, lines, sigLineNum);

      const bodyNode =
        node.childForFieldName("body") ??
        node.namedChildren.find(
          (c) => c !== null && (c.type === "block" || c.type === "arrow_expression_clause"),
        ) ??
        null;

      let bodyRange: AstBodyRange | undefined;
      if (bodyNode) {
        const bodyStartLine = bodyNode.startPosition.row + 1;
        const bodyEndLine = bodyNode.endPosition.row + 1;
        const lineCount = bodyEndLine - bodyStartLine + 1;
        const endPos =
          bodyNode.type === "arrow_expression_clause" &&
          source[bodyNode.endIndex] === ";"
            ? bodyNode.endIndex + 1
            : bodyNode.endIndex;
        bodyRange = {
          startIndex: bodyNode.startIndex,
          endIndex: endPos,
          startLine: bodyStartLine,
          endLine: bodyEndLine,
          lineCount,
          kind: bodyNode.type === "arrow_expression_clause" ? "arrow" : "block",
          indent: getLineIndent(lines, sigLineNum),
        };
      }

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: node.type === "local_function_statement" ? "local_function" : "method",
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable || node.type === "local_function_statement",
          isContainer: false,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyNode?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: owner,
          bodyRange,
        });
      }

      if ((visibility === "private" || visibility === "internal") && !insideCallable) {
        privateOrInternalSpans.push({
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          startLine,
          endLine,
          visibility,
          kind: node.type,
        });
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, parentContainerType, containerStack, true);
        }
      }
      return;
    }

    if (
      node.type === "property_declaration" ||
      node.type === "indexer_declaration" ||
      node.type === "field_declaration" ||
      node.type === "event_field_declaration" ||
      node.type === "event_declaration" ||
      node.type === "delegate_declaration"
    ) {
      const visibility = getCSharpVisibility(node, parentContainerType);
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const sigLineNum = findCSharpSignatureLine(node);
      const sigStartIdx = getSignatureStartIndex(source, lineStarts, lines, sigLineNum);

      const isField =
        node.type === "field_declaration" || node.type === "event_field_declaration";
      const name = isField
        ? getCSharpFieldName(node)
        : node.childForFieldName("name")?.text ?? null;

      let bodyRange: AstBodyRange | undefined;
      if (node.type === "property_declaration" || node.type === "indexer_declaration") {
        const accessors = node.namedChildren.find(
          (c) => c !== null && (c.type === "accessor_list" || c.type === "arrow_expression_clause"),
        );
        if (accessors) {
          const bStart = accessors.startPosition.row + 1;
          const bEnd = accessors.endPosition.row + 1;
          const lineCount = bEnd - bStart + 1;
          if (lineCount > 3) {
            bodyRange = {
              startIndex: accessors.startIndex,
              endIndex:
                accessors.type === "arrow_expression_clause" &&
                source[accessors.endIndex] === ";"
                  ? accessors.endIndex + 1
                  : accessors.endIndex,
              startLine: bStart,
              endLine: bEnd,
              lineCount,
              kind: accessors.type === "arrow_expression_clause" ? "arrow" : "block",
              indent: getLineIndent(lines, sigLineNum),
            };
          }
        }
      }

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: isField ? "field" : node.type.replace("_declaration", ""),
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyRange),
          isNested: insideCallable,
          isContainer: false,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyRange?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: owner,
          bodyRange,
        });
      }

      if ((visibility === "private" || visibility === "internal") && !insideCallable) {
        privateOrInternalSpans.push({
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          startLine,
          endLine,
          visibility,
          kind: node.type,
        });
      }

      // Still collect comments inside property/field initializers
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, parentContainerType, containerStack, insideCallable);
        }
      }
      return;
    }

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) {
        visit(child, parentContainerType, containerStack, insideCallable);
      }
    }
  };

  visit(root, null, [], false);
  void CS_MODIFIER_VISIBILITY;
  return { symbols, comments, privateOrInternalSpans };
}

// ============================================================================
// TypeScript / TSX / JavaScript AST Extraction
// ============================================================================

const TS_CLASS_TYPES = new Set(["class_declaration", "abstract_class_declaration"]);

function collectPrecedingTsDecorators(node: Node): Node[] {
  const decorators: Node[] = [];
  let prev = node.previousNamedSibling;
  while (prev && prev.type === "decorator") {
    decorators.unshift(prev);
    prev = prev.previousNamedSibling;
  }
  return decorators;
}

function getTsMemberVisibility(node: Node): SymbolVisibility {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (child.type === "accessibility_modifier") {
      if (child.text === "private") return "private";
      if (child.text === "protected") return "protected";
      if (child.text === "public") return "public";
    }
    if (child.type === "private_property_identifier") {
      return "private";
    }
  }
  const nameNode = node.childForFieldName("name");
  if (nameNode?.type === "private_property_identifier") {
    return "private";
  }
  return "public";
}

function unwrapCallableValue(node: Node | null): Node | null {
  if (!node) return null;
  if (
    node.type === "arrow_function" ||
    node.type === "function_expression" ||
    node.type === "generator_function"
  ) {
    return node;
  }
  if (node.type === "call_expression") {
    const args = node.childForFieldName("arguments");
    if (args) {
      for (let i = 0; i < args.namedChildCount; i++) {
        const inner = unwrapCallableValue(args.namedChild(i));
        if (inner) return inner;
      }
    }
  }
  if (node.type === "parenthesized_expression") {
    for (let i = 0; i < node.namedChildCount; i++) {
      const inner = unwrapCallableValue(node.namedChild(i));
      if (inner) return inner;
    }
  }
  if (node.type === "as_expression" || node.type === "satisfies_expression") {
    return unwrapCallableValue(node.namedChild(0));
  }
  return null;
}

function extractTsJsAst(
  root: Node,
  source: string,
  lines: string[],
  lineStarts: number[],
): {
  symbols: AstSymbolInfo[];
  comments: AstCommentSpan[];
  privateOrInternalSpans: AstMemberSpan[];
} {
  const symbols: AstSymbolInfo[] = [];
  const comments: AstCommentSpan[] = [];
  const privateOrInternalSpans: AstMemberSpan[] = [];

  const getEffectiveStart = (
    node: Node,
    exportWrapper: Node | null,
  ): { startLine: number; startIndex: number; sigLineNum: number; sigStartIdx: number } => {
    const anchor = exportWrapper ?? node;
    const precedingDecorators = collectPrecedingTsDecorators(anchor);
    const firstNode = precedingDecorators[0] ?? anchor;
    const startLine = firstNode.startPosition.row + 1;
    const startIndex = firstNode.startIndex;
    const sigLineNum = node.startPosition.row + 1;
    const sigStartIdx = getSignatureStartIndex(
      source,
      lineStarts,
      lines,
      exportWrapper ? exportWrapper.startPosition.row + 1 : sigLineNum,
    );
    // If exportWrapper has inline decorators (e.g., `@Injectable()\nexport class Svc`), put [L] on `export class` line
    let effectiveSigLine = sigLineNum;
    if (exportWrapper) {
      for (let i = 0; i < exportWrapper.childCount; i++) {
        const c = exportWrapper.child(i);
        if (c && c.type !== "decorator" && c.type !== "comment") {
          effectiveSigLine = c.startPosition.row + 1;
          break;
        }
      }
    }
    return {
      startLine,
      startIndex,
      sigLineNum: effectiveSigLine,
      sigStartIdx: getSignatureStartIndex(source, lineStarts, lines, effectiveSigLine),
    };
  };

  const visit = (
    node: Node,
    exportWrapper: Node | null,
    containerStack: string[],
    insideCallable: boolean,
  ): void => {
    if (node.type === "comment") {
      const text = node.text;
      comments.push({
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        isDocComment: text.startsWith("/**"),
        isMultiline: node.endPosition.row > node.startPosition.row,
      });
      return;
    }

    if (node.type === "export_statement") {
      const decl = node.childForFieldName("declaration");
      if (decl) {
        // Visit comments/decorators inside export_statement first, then declaration with exportWrapper
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (!child) continue;
          if (child.id === decl.id) {
            visit(child, node, containerStack, insideCallable);
          } else if (child.type === "comment") {
            visit(child, null, containerStack, insideCallable);
          }
        }
        return;
      }
    }

    if (TS_CLASS_TYPES.has(node.type)) {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const visibility: SymbolVisibility = exportWrapper ? "public" : "internal";
      const { startLine, startIndex, sigLineNum, sigStartIdx } = getEffectiveStart(
        node,
        exportWrapper,
      );
      const endLine = (exportWrapper ?? node).endPosition.row + 1;
      const bodyNode = node.childForFieldName("body");

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: "class",
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex,
          endIndex: (exportWrapper ?? node).endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable,
          isContainer: true,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyNode?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: owner,
        });
      }

      const nextStack = name ? [...containerStack, name] : containerStack;
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, null, nextStack, insideCallable);
        }
      }
      return;
    }

    if (
      node.type === "interface_declaration" ||
      node.type === "type_alias_declaration" ||
      node.type === "enum_declaration" ||
      node.type === "internal_module" ||
      node.type === "module"
    ) {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const visibility: SymbolVisibility = exportWrapper ? "public" : "internal";
      const { startLine, startIndex, sigLineNum, sigStartIdx } = getEffectiveStart(
        node,
        exportWrapper,
      );
      const endLine = (exportWrapper ?? node).endPosition.row + 1;
      const bodyNode = node.childForFieldName("body") ?? node.childForFieldName("value");

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: node.type.replace("_declaration", ""),
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex,
          endIndex: (exportWrapper ?? node).endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable,
          isContainer: node.type !== "type_alias_declaration",
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            node.type === "type_alias_declaration" ? undefined : bodyNode?.startIndex,
            (exportWrapper ?? node).endIndex,
          ),
          containerQualifiedName: owner,
        });
      }

      if (node.type === "internal_module" || node.type === "module") {
        const nextStack = name ? [...containerStack, name] : containerStack;
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child) visit(child, null, nextStack, insideCallable);
        }
        return;
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child?.type === "comment") {
          visit(child, null, containerStack, insideCallable);
        }
      }
      return;
    }

    if (
      node.type === "function_declaration" ||
      node.type === "generator_function_declaration" ||
      node.type === "function_signature" ||
      node.type === "method_definition" ||
      node.type === "abstract_method_signature" ||
      node.type === "method_signature"
    ) {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const isClassMember =
        node.type === "method_definition" ||
        node.type === "abstract_method_signature" ||
        node.type === "method_signature";
      const visibility: SymbolVisibility = isClassMember
        ? getTsMemberVisibility(node)
        : insideCallable
          ? "private"
          : exportWrapper
            ? "public"
            : "internal";

      const { startLine, startIndex, sigLineNum, sigStartIdx } = getEffectiveStart(
        node,
        exportWrapper,
      );
      const endLine = (exportWrapper ?? node).endPosition.row + 1;
      const bodyNode = node.childForFieldName("body");

      let bodyRange: AstBodyRange | undefined;
      if (bodyNode) {
        const bStart = bodyNode.startPosition.row + 1;
        const bEnd = bodyNode.endPosition.row + 1;
        bodyRange = {
          startIndex: bodyNode.startIndex,
          endIndex: bodyNode.endIndex,
          startLine: bStart,
          endLine: bEnd,
          lineCount: bEnd - bStart + 1,
          kind: "block",
          indent: getLineIndent(lines, sigLineNum),
        };
      }

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: isClassMember ? "method" : "function",
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex,
          endIndex: (exportWrapper ?? node).endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable,
          isContainer: false,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyNode?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: owner,
          bodyRange,
        });
      }

      if ((visibility === "private" || visibility === "internal") && !insideCallable) {
        privateOrInternalSpans.push({
          startIndex,
          endIndex: (exportWrapper ?? node).endIndex,
          startLine,
          endLine,
          visibility,
          kind: node.type,
        });
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, null, containerStack, true);
        }
      }
      return;
    }

    if (node.type === "public_field_definition" || node.type === "field_definition") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const visibility = getTsMemberVisibility(node);
      const { startLine, startIndex, sigLineNum, sigStartIdx } = getEffectiveStart(node, null);
      const endLine = node.endPosition.row + 1;
      const valueNode = node.childForFieldName("value");
      const callable = unwrapCallableValue(valueNode);
      const bodyNode = callable?.childForFieldName("body") ?? null;

      let bodyRange: AstBodyRange | undefined;
      if (bodyNode && bodyNode.type === "statement_block") {
        const bStart = bodyNode.startPosition.row + 1;
        const bEnd = bodyNode.endPosition.row + 1;
        bodyRange = {
          startIndex: bodyNode.startIndex,
          endIndex: bodyNode.endIndex,
          startLine: bStart,
          endLine: bEnd,
          lineCount: bEnd - bStart + 1,
          kind: "block",
          indent: getLineIndent(lines, sigLineNum),
        };
      }

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: callable ? "method" : "field",
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex,
          endIndex: node.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyRange),
          isNested: insideCallable,
          isContainer: false,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyRange?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: owner,
          bodyRange,
        });
      }

      if ((visibility === "private" || visibility === "internal") && !insideCallable) {
        privateOrInternalSpans.push({
          startIndex,
          endIndex: node.endIndex,
          startLine,
          endLine,
          visibility,
          kind: node.type,
        });
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, null, containerStack, Boolean(callable) || insideCallable);
        }
      }
      return;
    }

    if (
      (node.type === "lexical_declaration" || node.type === "variable_declaration") &&
      !insideCallable
    ) {
      const declarators = node.namedChildren.filter(
        (c): c is Node => c !== null && c.type === "variable_declarator",
      );
      if (declarators.length === 1) {
        const decl = declarators[0];
        const nameNode = decl.childForFieldName("name");
        const valueNode = decl.childForFieldName("value");
        const callable = unwrapCallableValue(valueNode);

        if (nameNode && callable) {
          const name = nameNode.text;
          const visibility: SymbolVisibility = exportWrapper ? "public" : "internal";
          const { startLine, startIndex, sigLineNum, sigStartIdx } = getEffectiveStart(
            node,
            exportWrapper,
          );
          const endLine = (exportWrapper ?? node).endPosition.row + 1;
          const bodyNode = callable.childForFieldName("body");

          let bodyRange: AstBodyRange | undefined;
          if (bodyNode && bodyNode.type === "statement_block") {
            const bStart = bodyNode.startPosition.row + 1;
            const bEnd = bodyNode.endPosition.row + 1;
            bodyRange = {
              startIndex: bodyNode.startIndex,
              endIndex: bodyNode.endIndex,
              startLine: bStart,
              endLine: bEnd,
              lineCount: bEnd - bStart + 1,
              kind: "block",
              indent: getLineIndent(lines, sigLineNum),
            };
          }

          const owner = containerStack[containerStack.length - 1];
          symbols.push({
            name,
            qualifiedName: owner ? `${owner}.${name}` : name,
            kind: "arrow_function",
            visibility,
            startLine,
            signatureLineNum: sigLineNum,
            endLine,
            startIndex,
            endIndex: (exportWrapper ?? node).endIndex,
            signatureStartIndex: sigStartIdx,
            hasBody: Boolean(bodyNode),
            isNested: false,
            isContainer: false,
            signatureLine: extractCompactSignature(
              source,
              sigStartIdx,
              bodyRange?.startIndex,
              (exportWrapper ?? node).endIndex,
            ),
            containerQualifiedName: owner,
            bodyRange,
          });

          if (visibility === "internal") {
            privateOrInternalSpans.push({
              startIndex,
              endIndex: (exportWrapper ?? node).endIndex,
              startLine,
              endLine,
              visibility,
              kind: "arrow_function",
            });
          }

          for (let i = 0; i < node.childCount; i++) {
            const child = node.child(i);
            if (child) {
              visit(child, null, containerStack, true);
            }
          }
          return;
        }
      }
    }

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) {
        visit(child, null, containerStack, insideCallable);
      }
    }
  };

  visit(root, null, [], false);
  return { symbols, comments, privateOrInternalSpans };
}

// ============================================================================
// Go AST Extraction
// ============================================================================

function getGoVisibility(name: string): SymbolVisibility {
  return /^[A-Z]/.test(name) ? "public" : "private";
}

function extractGoReceiverType(receiverNode: Node | null): string | undefined {
  if (!receiverNode) return undefined;
  const text = receiverNode.text;
  const match = /\*?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\)?$/.exec(
    text.replace(/[()]/g, "").trim(),
  );
  return match?.[1];
}

function extractGoAst(
  root: Node,
  source: string,
  lines: string[],
  lineStarts: number[],
): {
  symbols: AstSymbolInfo[];
  comments: AstCommentSpan[];
  privateOrInternalSpans: AstMemberSpan[];
} {
  const symbols: AstSymbolInfo[] = [];
  const comments: AstCommentSpan[] = [];
  const privateOrInternalSpans: AstMemberSpan[] = [];

  const visit = (node: Node, insideCallable: boolean): void => {
    if (node.type === "comment") {
      comments.push({
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        isDocComment: false,
        isMultiline: node.endPosition.row > node.startPosition.row,
      });
      return;
    }

    if (node.type === "type_declaration") {
      for (let i = 0; i < node.namedChildCount; i++) {
        const spec = node.namedChild(i);
        if (!spec || spec.type !== "type_spec") continue;
        const nameNode = spec.childForFieldName("name");
        const typeNode = spec.childForFieldName("type");
        const name = nameNode?.text ?? "";
        if (!name) continue;

        const visibility = getGoVisibility(name);
        const startLine = spec.startPosition.row + 1;
        const endLine = spec.endPosition.row + 1;
        const sigStartIdx = getSignatureStartIndex(source, lineStarts, lines, startLine);

        const bodyIdx =
          typeNode && (typeNode.type === "struct_type" || typeNode.type === "interface_type")
            ? typeNode.startIndex
            : undefined;

        symbols.push({
          name,
          qualifiedName: name,
          kind: typeNode?.type.replace("_type", "") ?? "type",
          visibility,
          startLine,
          signatureLineNum: startLine,
          endLine,
          startIndex: node.namedChildCount === 1 ? node.startIndex : spec.startIndex,
          endIndex: node.namedChildCount === 1 ? node.endIndex : spec.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyIdx),
          isNested: false,
          isContainer: typeNode?.type === "struct_type" || typeNode?.type === "interface_type",
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyIdx,
            spec.endIndex,
          ),
        });

        if (visibility === "private") {
          privateOrInternalSpans.push({
            startIndex: node.namedChildCount === 1 ? node.startIndex : spec.startIndex,
            endIndex: node.namedChildCount === 1 ? node.endIndex : spec.endIndex,
            startLine,
            endLine,
            visibility,
            kind: "type",
          });
        }
      }
      return;
    }

    if (node.type === "function_declaration" || node.type === "method_declaration") {
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const receiverType =
        node.type === "method_declaration"
          ? extractGoReceiverType(node.childForFieldName("receiver"))
          : undefined;
      const bodyNode = node.childForFieldName("body");
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;
      const sigStartIdx = getSignatureStartIndex(source, lineStarts, lines, startLine);
      const visibility = name ? getGoVisibility(name) : "private";

      let bodyRange: AstBodyRange | undefined;
      if (bodyNode) {
        const bStart = bodyNode.startPosition.row + 1;
        const bEnd = bodyNode.endPosition.row + 1;
        bodyRange = {
          startIndex: bodyNode.startIndex,
          endIndex: bodyNode.endIndex,
          startLine: bStart,
          endLine: bEnd,
          lineCount: bEnd - bStart + 1,
          kind: "block",
          indent: getLineIndent(lines, startLine),
        };
      }

      if (name) {
        symbols.push({
          name,
          qualifiedName: receiverType ? `${receiverType}.${name}` : name,
          kind: node.type === "method_declaration" ? "method" : "function",
          visibility,
          startLine,
          signatureLineNum: startLine,
          endLine,
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable,
          isContainer: false,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyNode?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: receiverType,
          bodyRange,
        });
      }

      if (visibility === "private" && !insideCallable) {
        privateOrInternalSpans.push({
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          startLine,
          endLine,
          visibility,
          kind: node.type,
        });
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) visit(child, true);
      }
      return;
    }

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) visit(child, insideCallable);
    }
  };

  visit(root, false);
  return { symbols, comments, privateOrInternalSpans };
}

// ============================================================================
// Python AST Extraction
// ============================================================================

function getPythonVisibility(name: string): SymbolVisibility {
  if (name.startsWith("__") && name.endsWith("__")) {
    return "public";
  }
  return name.startsWith("_") ? "private" : "public";
}

function getPythonDocstringNode(blockNode: Node | null): Node | null {
  if (!blockNode) return null;
  const firstNamed = blockNode.namedChild(0);
  if (firstNamed?.type === "expression_statement") {
    const inner = firstNamed.namedChild(0);
    if (inner?.type === "string") {
      return firstNamed;
    }
  }
  return null;
}

function extractPythonAst(
  root: Node,
  source: string,
  lines: string[],
  lineStarts: number[],
): {
  symbols: AstSymbolInfo[];
  comments: AstCommentSpan[];
  privateOrInternalSpans: AstMemberSpan[];
} {
  const symbols: AstSymbolInfo[] = [];
  const comments: AstCommentSpan[] = [];
  const privateOrInternalSpans: AstMemberSpan[] = [];

  const visit = (
    node: Node,
    decoratedWrapper: Node | null,
    containerStack: string[],
    insideCallable: boolean,
  ): void => {
    if (node.type === "comment") {
      comments.push({
        startIndex: node.startIndex,
        endIndex: node.endIndex,
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        isDocComment: false,
        isMultiline: false,
      });
      return;
    }

    if (node.type === "decorated_definition") {
      const defNode = node.childForFieldName("definition");
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (!child) continue;
        if (defNode && child.id === defNode.id) {
          visit(child, node, containerStack, insideCallable);
        } else if (child.type === "comment") {
          visit(child, null, containerStack, insideCallable);
        }
      }
      return;
    }

    if (node.type === "class_definition" || node.type === "function_definition") {
      const isClass = node.type === "class_definition";
      const nameNode = node.childForFieldName("name");
      const name = nameNode?.text ?? "";
      const visibility: SymbolVisibility = insideCallable
        ? "private"
        : name
          ? getPythonVisibility(name)
          : "public";

      const outer = decoratedWrapper ?? node;
      const startLine = outer.startPosition.row + 1;
      const endLine = outer.endPosition.row + 1;
      const sigLineNum = node.startPosition.row + 1;
      const sigStartIdx = getSignatureStartIndex(source, lineStarts, lines, sigLineNum);
      const bodyNode = node.childForFieldName("body");

      const docstringNode = getPythonDocstringNode(bodyNode);
      if (docstringNode) {
        comments.push({
          startIndex: docstringNode.startIndex,
          endIndex: docstringNode.endIndex,
          startLine: docstringNode.startPosition.row + 1,
          endLine: docstringNode.endPosition.row + 1,
          isDocComment: true,
          isMultiline: docstringNode.endPosition.row > docstringNode.startPosition.row,
        });
      }

      let bodyRange: AstBodyRange | undefined;
      if (!isClass && bodyNode) {
        const bStart = bodyNode.startPosition.row + 1;
        const bEnd = bodyNode.endPosition.row + 1;
        // Python body starts on the line after `:`
        const firstBodyLine = Math.max(sigLineNum + 1, bStart);
        const lineCount = Math.max(0, bEnd - firstBodyLine + 1);
        const startIdx = lineStarts[firstBodyLine - 1] ?? bodyNode.startIndex;
        bodyRange = {
          startIndex: startIdx,
          endIndex: bodyNode.endIndex,
          startLine: firstBodyLine,
          endLine: bEnd,
          lineCount,
          kind: "python_block",
          indent: getLineIndent(lines, sigLineNum),
        };
      }

      if (name) {
        const owner = containerStack[containerStack.length - 1];
        symbols.push({
          name,
          qualifiedName: owner ? `${owner}.${name}` : name,
          kind: isClass ? "class" : owner ? "method" : "function",
          visibility,
          startLine,
          signatureLineNum: sigLineNum,
          endLine,
          startIndex: outer.startIndex,
          endIndex: outer.endIndex,
          signatureStartIndex: sigStartIdx,
          hasBody: Boolean(bodyNode),
          isNested: insideCallable,
          isContainer: isClass,
          signatureLine: extractCompactSignature(
            source,
            sigStartIdx,
            bodyNode?.startIndex,
            node.endIndex,
          ),
          containerQualifiedName: owner,
          bodyRange,
        });
      }

      if (visibility === "private" && !insideCallable) {
        privateOrInternalSpans.push({
          startIndex: outer.startIndex,
          endIndex: outer.endIndex,
          startLine,
          endLine,
          visibility,
          kind: node.type,
        });
      }

      const nextStack = isClass && name ? [...containerStack, name] : containerStack;
      const nextInsideCallable = insideCallable || !isClass;
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) {
          visit(child, null, nextStack, nextInsideCallable);
        }
      }
      return;
    }

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child) {
        visit(child, null, containerStack, insideCallable);
      }
    }
  };

  visit(root, null, [], false);
  return { symbols, comments, privateOrInternalSpans };
}

// ============================================================================
// Analysis & Progressive Degradation Renderer
// ============================================================================

export async function analyzeWithTreeSitter(
  filePath: string,
  source: string,
): Promise<AstAnalysisResult | null> {
  const normalizedSource = source.replace(/\r\n/g, "\n");
  const lines = normalizedSource.split("\n");
  const lineStarts = computeLineStarts(normalizedSource);

  return withTreeSitterAst(filePath, normalizedSource, (langId, root) => {
    let extracted: {
      symbols: AstSymbolInfo[];
      comments: AstCommentSpan[];
      privateOrInternalSpans: AstMemberSpan[];
    };

    if (langId === "c_sharp") {
      extracted = extractCSharpAst(root, normalizedSource, lines, lineStarts);
    } else if (langId === "typescript" || langId === "tsx" || langId === "javascript") {
      extracted = extractTsJsAst(root, normalizedSource, lines, lineStarts);
    } else if (langId === "go") {
      extracted = extractGoAst(root, normalizedSource, lines, lineStarts);
    } else {
      extracted = extractPythonAst(root, normalizedSource, lines, lineStarts);
    }

    return {
      langId,
      source: normalizedSource,
      lines,
      symbols: extracted.symbols,
      comments: extracted.comments,
      privateOrInternalSpans: extracted.privateOrInternalSpans,
    };
  });
}

function expandSpanToFullLines(
  source: string,
  startIndex: number,
  endIndex: number,
): { start: number; end: number } {
  let s = startIndex;
  while (s > 0 && (source[s - 1] === " " || source[s - 1] === "\t")) {
    s--;
  }
  let e = endIndex;
  while (e < source.length && (source[e] === " " || source[e] === "\t")) {
    e++;
  }
  if (e < source.length && source[e] === "\n") {
    e++;
  }
  return { start: s, end: e };
}

function renderCompactPublicSignatures(analysis: AstAnalysisResult): string {
  const publicSymbols = analysis.symbols.filter(
    (s) => !s.isNested && (s.visibility === "public" || s.visibility === "protected"),
  );
  const selected =
    publicSymbols.length > 0
      ? publicSymbols
      : analysis.symbols.filter((s) => !s.isNested);

  if (selected.length === 0) {
    return analysis.source.trim();
  }

  const commentPrefix = analysis.langId === "python" ? "#" : "//";
  const out: string[] = [
    `${commentPrefix} [Compact public signatures - max_tokens budget applied]`,
  ];

  const sorted = [...selected].sort((a, b) => a.startLine - b.startLine);
  for (const sym of sorted) {
    const indent = sym.containerQualifiedName ? "  " : "";
    out.push(`${indent}[L${sym.startLine}-L${sym.endLine}] ${sym.signatureLine}`);
  }

  return out.join("\n").trim();
}

export function enforceTokenBudget(
  text: string,
  maxTokens: number,
  commentPrefix = "//",
): string {
  if (maxTokens <= 0) {
    return "";
  }
  if (estimateTokens(text) <= maxTokens) {
    return text;
  }

  const lines = text.split("\n");
  if (lines.length <= 1) {
    const maxChars = Math.max(4, maxTokens * 4);
    if (text.length <= maxChars) return text;
    if (maxChars <= 16) return text.slice(0, maxChars);
    return `${text.slice(0, maxChars - 3)}...`;
  }

  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const remaining = lines.length - i;
    const notice = `${commentPrefix} ... [${remaining} lines truncated to fit max_tokens=${maxTokens}]`;
    const candidate = [...kept, lines[i], notice].join("\n");
    if (estimateTokens(candidate) <= maxTokens) {
      kept.push(lines[i]);
    } else {
      const withNotice = [...kept, notice].join("\n");
      if (kept.length > 0 && estimateTokens(withNotice) <= maxTokens) {
        return withNotice;
      }
      break;
    }
  }

  if (kept.length > 0) {
    const joined = kept.join("\n");
    if (estimateTokens(joined) <= maxTokens) {
      return joined;
    }
  }

  const fallbackChars = Math.max(4, maxTokens * 4);
  return text.slice(0, fallbackChars);
}

/**
 * Render an AST skeleton at the requested detail level (0..3), optionally enforcing `maxTokens`.
 */
export function renderAstSkeleton(
  analysis: AstAnalysisResult,
  level: SkeletonDetailLevel = 0,
  maxTokens?: number,
): string {
  const commentPrefix = analysis.langId === "python" ? "#" : "//";

  if (level === 3) {
    const compact = renderCompactPublicSignatures(analysis);
    return maxTokens !== undefined
      ? enforceTokenBudget(compact, maxTokens, commentPrefix)
      : compact;
  }

  const edits: SourceEdit[] = [];

  // 1. Insert [Lstart-Lend] prefixes on non-nested symbols (and non-omitted in level 2)
  for (const sym of analysis.symbols) {
    if (sym.isNested) continue;
    if (level >= 2 && (sym.visibility === "private" || sym.visibility === "internal")) {
      continue;
    }
    edits.push({
      start: sym.signatureStartIndex,
      end: sym.signatureStartIndex,
      replacement: `[L${sym.startLine}-L${sym.endLine}] `,
      isInsertion: true,
    });
  }

  // 2. Collapse method/function/arrow bodies > 3 lines
  const collapsedBodyRanges: Array<{ start: number; end: number }> = [];
  for (const sym of analysis.symbols) {
    if (sym.isNested || !sym.bodyRange) continue;
    if (level >= 2 && (sym.visibility === "private" || sym.visibility === "internal")) {
      continue;
    }
    if (sym.bodyRange.lineCount > 3) {
      collapsedBodyRanges.push({
        start: sym.bodyRange.startIndex,
        end: sym.bodyRange.endIndex,
      });
      edits.push({
        start: sym.bodyRange.startIndex,
        end: sym.bodyRange.endIndex,
        replacement: makeBodyPlaceholder(analysis.langId, sym.bodyRange),
      });
    }
  }

  // 3. Level 2: hide private & internal members/fields/helpers
  const omittedSpans: Array<{ start: number; end: number }> = [];
  let omittedCount = 0;
  if (level >= 2) {
    for (const span of analysis.privateOrInternalSpans) {
      const expanded = expandSpanToFullLines(
        analysis.source,
        span.startIndex,
        span.endIndex,
      );
      omittedSpans.push(expanded);
      edits.push({
        start: expanded.start,
        end: expanded.end,
        replacement: "",
      });
      omittedCount++;
    }
  }

  // 4. Comments & doc comments
  for (const comment of analysis.comments) {
    const insideCollapsedOrOmitted =
      collapsedBodyRanges.some(
        (r) => comment.startIndex >= r.start && comment.endIndex <= r.end,
      ) ||
      omittedSpans.some(
        (r) => comment.startIndex >= r.start && comment.endIndex <= r.end,
      );
    if (insideCollapsedOrOmitted) {
      continue;
    }

    if (level === 0) {
      // In Level 0, preserve single-line comments & XML/JSDoc comments;
      // collapse only very long (> 6 lines) non-doc block comments.
      const lineCount = comment.endLine - comment.startLine + 1;
      if (!comment.isDocComment && comment.isMultiline && lineCount > 6) {
        edits.push({
          start: comment.startIndex,
          end: comment.endIndex,
          replacement: makeCommentPlaceholder(analysis.langId, lineCount),
        });
      }
    } else {
      // Level >= 1: strip ALL comments, XML docs (///), JSDoc, and Python docstrings
      const expanded = expandSpanToFullLines(
        analysis.source,
        comment.startIndex,
        comment.endIndex,
      );
      edits.push({
        start: expanded.start,
        end: expanded.end,
        replacement: "",
      });
    }
  }

  let rendered = applySourceEdits(analysis.source, edits);
  if (level >= 2 && omittedCount > 0) {
    rendered = `${rendered}\n${commentPrefix} [${omittedCount} private/internal member(s) omitted]`;
  }

  if (maxTokens !== undefined) {
    return enforceTokenBudget(rendered, maxTokens, commentPrefix);
  }
  return rendered;
}
