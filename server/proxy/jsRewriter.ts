import crypto from 'node:crypto';
import * as acorn from 'acorn';
import { isAlreadyProxiedPath, resolveSafeUrl, rewriteUrlPreservingFragment } from './cssRewriter.ts';

export type JsRewriteMode = 'module' | 'script' | 'auto';

export interface JsRewriteOptions {
  baseUrl: string;
  buildAssetUrl: (resolvedUrl: string) => string;
  maxBytes?: number;
  mode?: JsRewriteMode;
  cacheKey?: string;
}

export interface JsRewriteResult {
  code: string;
  modified: boolean;
  parseError?: string;
}

type CachedEdit =
  | {
      start: number;
      end: number;
      kind: 'url';
      resolvedUrl: string;
    }
  | {
      start: number;
      end: number;
      kind: 'raw';
      replacement: string;
    };

type AstCacheEntry =
  | { kind: 'unmodified' }
  | { kind: 'error'; parseError: string }
  | { kind: 'edits'; edits: CachedEdit[] };

const REWRITTEN_MARKER = '/*__hz_rw__*/';
const DEFAULT_MAX_BYTES = 1536 * 1024; // 1.5 MB
const MAX_AST_CACHE_ENTRIES = 160;

const astPlanCache = new Map<string, AstCacheEntry>();

export function clearJsAstCache(): void {
  astPlanCache.clear();
}

const HAS_IMPORT_OR_EXPORT = /\b(?:import|export)\b/;
const HAS_LOCATION_TOKEN = /\blocation\b/;
const HAS_LOCATION_MUTATION_PROP = /\b(?:assign|replace|href)\b/;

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
  for (const key in node) {
    if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (let i = 0; i < child.length; i++) {
        const item = child[i];
        if (isAstNode(item)) {
          walkAst(item, visitor);
        }
      }
    } else if (isAstNode(child)) {
      walkAst(child, visitor);
    }
  }
}

function parseJsSafely(
  code: string,
  mode: JsRewriteMode,
  hasModuleSyntax: boolean
): { ast: AstNode; sourceType: 'module' | 'script' } {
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
  if (mode === 'script' || (mode === 'auto' && !hasModuleSyntax)) {
    return { ast: tryParse('script'), sourceType: 'script' };
  }
  try {
    return { ast: tryParse('module'), sourceType: 'module' };
  } catch {
    return { ast: tryParse('script'), sourceType: 'script' };
  }
}

function resolveLiteralModuleSpecifier(rawSpec: string, baseUrl: string): string | null {
  if (!isRelativeOrAbsoluteUrlSpecifier(rawSpec) || isAlreadyProxiedPath(rawSpec)) {
    return null;
  }
  const resolved = resolveSafeUrl(rawSpec, baseUrl);
  if (!resolved || resolved.startsWith('data:')) {
    return null;
  }
  return resolved;
}

function getAstCacheKey(code: string, baseUrl: string, mode: JsRewriteMode): string {
  return crypto
    .createHash('sha256')
    .update(mode)
    .update('\0')
    .update(baseUrl)
    .update('\0')
    .update(code)
    .digest('base64url');
}

function setAstCache(key: string, entry: AstCacheEntry): void {
  if (astPlanCache.size >= MAX_AST_CACHE_ENTRIES) {
    const oldest = astPlanCache.keys().next().value;
    if (oldest) astPlanCache.delete(oldest);
  }
  astPlanCache.set(key, entry);
}

function applyCachedEdits(
  code: string,
  edits: CachedEdit[],
  buildAssetUrl: (resolvedUrl: string) => string
): string {
  const urlMemo = new Map<string, string>();
  const resolveMemoized = (resolvedUrl: string): string => {
    let rewritten = urlMemo.get(resolvedUrl);
    if (rewritten === undefined) {
      rewritten = rewriteUrlPreservingFragment(resolvedUrl, buildAssetUrl);
      urlMemo.set(resolvedUrl, rewritten);
    }
    return JSON.stringify(rewritten);
  };

  // Single-pass assembly avoids O(N * edits) repeated string copying on large bundles
  const parts: string[] = [REWRITTEN_MARKER];
  let cursor = 0;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (edit.start > cursor) {
      parts.push(code.slice(cursor, edit.start));
    }
    parts.push(edit.kind === 'url' ? resolveMemoized(edit.resolvedUrl) : edit.replacement);
    cursor = edit.end;
  }
  if (cursor < code.length) {
    parts.push(code.slice(cursor));
  }
  return parts.join('');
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
  if (code.length * 3 > maxBytes && Buffer.byteLength(code, 'utf8') > maxBytes) {
    return { code, modified: false };
  }

  // Fast-path skip when none of the target tokens appear as standalone identifiers/keywords
  const hasModuleSyntax = HAS_IMPORT_OR_EXPORT.test(code);
  const hasLocationMutation =
    HAS_LOCATION_TOKEN.test(code) && HAS_LOCATION_MUTATION_PROP.test(code);
  if (!hasModuleSyntax && !hasLocationMutation) {
    return { code, modified: false };
  }

  const mode = options.mode ?? 'auto';
  const cacheKey = options.cacheKey
    ? `${mode}\0${options.baseUrl}\0${options.cacheKey}`
    : getAstCacheKey(code, options.baseUrl, mode);
  const cached = astPlanCache.get(cacheKey);
  if (cached) {
    astPlanCache.delete(cacheKey);
    astPlanCache.set(cacheKey, cached);
    if (cached.kind === 'unmodified') {
      return { code, modified: false };
    }
    if (cached.kind === 'error') {
      return { code, modified: false, parseError: cached.parseError };
    }
    return {
      code: applyCachedEdits(code, cached.edits, options.buildAssetUrl),
      modified: true,
    };
  }

  let parsed: { ast: AstNode; sourceType: 'module' | 'script' };
  try {
    parsed = parseJsSafely(code, mode, hasModuleSyntax);
  } catch (err) {
    const parseError = err instanceof Error ? err.message : 'JS parse failed';
    setAstCache(cacheKey, { kind: 'error', parseError });
    return {
      code,
      modified: false,
      parseError,
    };
  }

  const edits: CachedEdit[] = [];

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
      const resolvedUrl = resolveLiteralModuleSpecifier(node.source.value, options.baseUrl);
      if (resolvedUrl) {
        edits.push({
          start: node.source.start,
          end: node.source.end,
          kind: 'url',
          resolvedUrl,
        });
      }
      return;
    }

    // 2. Dynamic import(expr)
    if (node.type === 'ImportExpression' && isAstNode(node.source)) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        const resolvedUrl = resolveLiteralModuleSpecifier(node.source.value, options.baseUrl);
        if (resolvedUrl) {
          edits.push({
            start: node.source.start,
            end: node.source.end,
            kind: 'url',
            resolvedUrl,
          });
        }
      } else {
        const inner = code.slice(node.source.start, node.source.end);
        edits.push({
          start: node.source.start,
          end: node.source.end,
          kind: 'raw',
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
          kind: 'raw',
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
        kind: 'raw',
        replacement: `(window.__horizonNavAssign?window.__horizonNavAssign(${rhsCode}):(${rhsCode}))`,
      });
    }
  });

  if (edits.length === 0) {
    setAstCache(cacheKey, { kind: 'unmodified' });
    return { code, modified: false };
  }

  // Deduplicate / skip overlapping edits (outermost wins)
  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: CachedEdit[] = [];
  let lastEnd = -1;
  for (const edit of edits) {
    if (edit.start >= lastEnd) {
      nonOverlapping.push(edit);
      lastEnd = edit.end;
    }
  }

  setAstCache(cacheKey, { kind: 'edits', edits: nonOverlapping });

  return {
    code: applyCachedEdits(code, nonOverlapping, options.buildAssetUrl),
    modified: true,
  };
}
