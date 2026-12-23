import * as acorn from 'acorn';
import { isAlreadyProxiedPath, resolveSafeUrl, rewriteUrlPreservingFragment } from './cssRewriter.ts';

export type JsRewriteMode = 'module' | 'script' | 'auto';

export interface JsRewriteOptions {
  baseUrl: string;
  buildAssetUrl: (resolvedUrl: string) => string;
  maxBytes?: number;
  mode?: JsRewriteMode;
}

export interface JsRewriteResult {
  code: string;
  modified: boolean;
  parseError?: string;
}

interface RangeEdit {
  start: number;
  end: number;
  replacement: string;
}

const REWRITTEN_MARKER = '/*__hz_rw__*/';
const DEFAULT_MAX_BYTES = 1536 * 1024; // 1.5 MB

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function isAstNode(val: unknown): val is AstNode {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as AstNode).type === 'string' &&
    typeof (val as AstNode).start === 'number' &&
    typeof (val as AstNode).end === 'number'
  );
}

function isRelativeOrAbsoluteUrlSpecifier(spec: string): boolean {
  const s = spec.trim();
  if (!s) return false;
  if (s.startsWith('./') || s.startsWith('../') || s.startsWith('/') || s.startsWith('//')) {
    return true;
  }
  return /^https?:\/\//i.test(s);
}

function isLocationMemberObject(node: AstNode): boolean {
  if (node.type === 'Identifier' && node.name === 'location') {
    return true;
  }
  if (node.type === 'MemberExpression' && !node.computed) {
    const obj = node.object as AstNode | undefined;
    const prop = node.property as AstNode | undefined;
    if (
      obj &&
      obj.type === 'Identifier' &&
      (obj.name === 'window' || obj.name === 'self' || obj.name === 'document' || obj.name === 'globalThis') &&
      prop &&
      prop.type === 'Identifier' &&
      prop.name === 'location'
    ) {
      return true;
    }
  }
  return false;
}

function walkAst(node: AstNode, visitor: (n: AstNode) => void): void {
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isAstNode(item)) {
          walkAst(item, visitor);
        }
      }
    } else if (isAstNode(child)) {
      walkAst(child, visitor);
    }
  }
}

function parseJsSafely(code: string, mode: JsRewriteMode): { ast: AstNode; sourceType: 'module' | 'script' } {
  const tryParse = (sourceType: 'module' | 'script') =>
    acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType,
      allowHashBang: true,
      allowReturnOutsideFunction: sourceType === 'script',
    }) as unknown as AstNode;

  if (mode === 'module') {
    return { ast: tryParse('module'), sourceType: 'module' };
  }
  if (mode === 'script') {
    return { ast: tryParse('script'), sourceType: 'script' };
  }
  try {
    return { ast: tryParse('module'), sourceType: 'module' };
  } catch {
    return { ast: tryParse('script'), sourceType: 'script' };
  }
}

function rewriteLiteralModuleSpecifier(
  rawSpec: string,
  baseUrl: string,
  buildAssetUrl: (resolvedUrl: string) => string
): string | null {
  if (!isRelativeOrAbsoluteUrlSpecifier(rawSpec) || isAlreadyProxiedPath(rawSpec)) {
    return null;
  }
  const resolved = resolveSafeUrl(rawSpec, baseUrl);
  if (!resolved || resolved.startsWith('data:')) {
    return null;
  }
  return rewriteUrlPreservingFragment(resolved, buildAssetUrl);
}

/**
 * AST-based JavaScript rewriter (Acorn).
 * Safely rewrites only high-confidence URL sinks without regex corruption:
 * - static import / export ... from specifiers
 * - dynamic import(...) expressions
 * - location.assign(...) / location.replace(...)
 * - assignments to location.href = ...
 *
 * On any parse error or oversized file, returns the original script untouched.
 */
export function rewriteJavaScriptAst(code: string, options: JsRewriteOptions): JsRewriteResult {
  if (!code || !code.trim()) {
    return { code, modified: false };
  }

  // Prevent double-rewriting
  if (code.startsWith(REWRITTEN_MARKER)) {
    return { code, modified: false };
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (Buffer.byteLength(code, 'utf8') > maxBytes) {
    return { code, modified: false };
  }

  // Fast-path skip when none of the target tokens appear anywhere in source
  if (
    !code.includes('import') &&
    !code.includes('export') &&
    !code.includes('location')
  ) {
    return { code, modified: false };
  }

  let parsed: { ast: AstNode; sourceType: 'module' | 'script' };
  try {
    parsed = parseJsSafely(code, options.mode ?? 'auto');
  } catch (err) {
    return {
      code,
      modified: false,
      parseError: err instanceof Error ? err.message : 'JS parse failed',
    };
  }

  const edits: RangeEdit[] = [];

  walkAst(parsed.ast, (node) => {
    // 1. Static import / export ... from "specifier"
    if (
      (node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration') &&
      isAstNode(node.source) &&
      node.source.type === 'Literal' &&
      typeof node.source.value === 'string'
    ) {
      const rewritten = rewriteLiteralModuleSpecifier(
        node.source.value,
        options.baseUrl,
        options.buildAssetUrl
      );
      if (rewritten) {
        edits.push({
          start: node.source.start,
          end: node.source.end,
          replacement: JSON.stringify(rewritten),
        });
      }
      return;
    }

    // 2. Dynamic import(expr)
    if (node.type === 'ImportExpression' && isAstNode(node.source)) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        const rewritten = rewriteLiteralModuleSpecifier(
          node.source.value,
          options.baseUrl,
          options.buildAssetUrl
        );
        if (rewritten) {
          edits.push({
            start: node.source.start,
            end: node.source.end,
            replacement: JSON.stringify(rewritten),
          });
        }
      } else {
        const inner = code.slice(node.source.start, node.source.end);
        edits.push({
          start: node.source.start,
          end: node.source.end,
          replacement: `(window.__horizonRewriteAssetUrl?window.__horizonRewriteAssetUrl(${inner}):(${inner}))`,
        });
      }
      return;
    }

    // 3. location.assign(url) / location.replace(url) (incl. window/self/document/globalThis)
    if (
      node.type === 'CallExpression' &&
      isAstNode(node.callee) &&
      node.callee.type === 'MemberExpression' &&
      !node.callee.computed &&
      isAstNode(node.callee.object) &&
      isLocationMemberObject(node.callee.object) &&
      isAstNode(node.callee.property) &&
      node.callee.property.type === 'Identifier' &&
      (node.callee.property.name === 'assign' || node.callee.property.name === 'replace') &&
      Array.isArray(node.arguments) &&
      node.arguments.length >= 1
    ) {
      const helper =
        node.callee.property.name === 'replace'
          ? 'window.__horizonNavReplace'
          : 'window.__horizonNavAssign';
      const firstArg = node.arguments[0] as AstNode;
      if (isAstNode(firstArg)) {
        const argCode = code.slice(firstArg.start, firstArg.end);
        edits.push({
          start: node.start,
          end: node.end,
          replacement: `(window.${helper.slice(7)}?${helper}(${argCode}):undefined)`,
        });
      }
      return;
    }

    // 4. location.href = expr (assignments only — reads remain intact)
    if (
      node.type === 'AssignmentExpression' &&
      node.operator === '=' &&
      isAstNode(node.left) &&
      node.left.type === 'MemberExpression' &&
      !node.left.computed &&
      isAstNode(node.left.object) &&
      isLocationMemberObject(node.left.object) &&
      isAstNode(node.left.property) &&
      node.left.property.type === 'Identifier' &&
      node.left.property.name === 'href' &&
      isAstNode(node.right)
    ) {
      const rhsCode = code.slice(node.right.start, node.right.end);
      edits.push({
        start: node.start,
        end: node.end,
        replacement: `(window.__horizonNavAssign?window.__horizonNavAssign(${rhsCode}):(${rhsCode}))`,
      });
    }
  });

  if (edits.length === 0) {
    return { code, modified: false };
  }

  // Deduplicate / skip overlapping edits (outermost wins)
  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: RangeEdit[] = [];
  let lastEnd = -1;
  for (const edit of edits) {
    if (edit.start >= lastEnd) {
      nonOverlapping.push(edit);
      lastEnd = edit.end;
    }
  }

  // Apply in reverse order so earlier offsets stay exact
  let output = code;
  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const edit = nonOverlapping[i];
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }

  return {
    code: `${REWRITTEN_MARKER}${output}`,
    modified: true,
  };
}
