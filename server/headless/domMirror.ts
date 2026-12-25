import crypto from 'node:crypto';
import { rewriteCssUrls } from '../proxy/cssRewriter.ts';
import type {
  DomDeltaOp,
  DomMirrorDelta,
  DomMirrorSnapshot,
  SerializedDomNode,
} from './headlessTypes.ts';

export const MAX_DOM_RESOURCES_PER_SESSION = 1500;
export const MAX_SERIALIZED_NODES_PER_SNAPSHOT = 12_000;
export const MAX_SERIALIZED_NODES_PER_DELTA = 1_500;
export const MAX_DOM_DEPTH = 96;
export const MAX_TEXT_NODE_CHARS = 32_000;
export const MAX_STYLE_TEXT_CHARS = 256_000;
export const MAX_ATTR_VALUE_CHARS = 8_192;
export const MAX_DATA_URI_CHARS = 64_000;
const MAX_DELTA_OPS_PER_BATCH = 600;
const DOM_DELTA_THROTTLE_MS = 48;

export interface DomSanitizeLimits {
  maxNodes?: number;
  maxDepth?: number;
  maxTextChars?: number;
}

interface DomBudget {
  count: number;
  maxNodes: number;
  maxDepth: number;
  maxTextChars: number;
  omittedNodes: number;
  truncated: boolean;
}

function createBudget(limits: DomSanitizeLimits | undefined, defaultMaxNodes: number): DomBudget {
  return {
    count: 0,
    maxNodes: Math.max(1, limits?.maxNodes ?? defaultMaxNodes),
    maxDepth: Math.max(1, limits?.maxDepth ?? MAX_DOM_DEPTH),
    maxTextChars: Math.max(16, limits?.maxTextChars ?? MAX_TEXT_NODE_CHARS),
    omittedNodes: 0,
    truncated: false,
  };
}

function countSubtreeNodes(node: SerializedDomNode): number {
  let total = 1;
  if (node.k === 'el') {
    if (Array.isArray(node.children)) {
      for (const ch of node.children) total += countSubtreeNodes(ch);
    }
    if (Array.isArray(node.shadow)) {
      for (const ch of node.shadow) total += countSubtreeNodes(ch);
    }
    if (node.iframe) {
      if (Array.isArray(node.iframe.head)) {
        for (const ch of node.iframe.head) total += countSubtreeNodes(ch);
      }
      if (Array.isArray(node.iframe.children)) {
        for (const ch of node.iframe.children) total += countSubtreeNodes(ch);
      }
    }
  }
  return total;
}

function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

export interface DomResourceEntry {
  url: string;
  referer: string;
  resourceType: 'stylesheet' | 'image' | 'font' | 'media' | 'other';
  createdAt: number;
}

/**
 * Per-session allowlist of resource URLs discovered inside that session's live headless page.
 * The /api/headless/dom/resource endpoint will ONLY fetch URLs registered here (plus full SSRF guard).
 */
export class SessionDomResourceStore {
  private readonly byToken = new Map<string, DomResourceEntry>();
  private readonly tokenByUrl = new Map<string, string>();
  private readonly sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  register(
    resolvedUrl: string,
    referer: string,
    resourceType: DomResourceEntry['resourceType'] = 'other'
  ): string {
    const existing = this.tokenByUrl.get(resolvedUrl);
    if (existing) {
      return this.buildProxyUrl(existing);
    }

    if (this.byToken.size >= MAX_DOM_RESOURCES_PER_SESSION) {
      const oldestToken = this.byToken.keys().next().value;
      if (oldestToken) {
        const oldEntry = this.byToken.get(oldestToken);
        this.byToken.delete(oldestToken);
        if (oldEntry) this.tokenByUrl.delete(oldEntry.url);
      }
    }

    const token = crypto.randomBytes(12).toString('base64url');
    this.byToken.set(token, {
      url: resolvedUrl,
      referer,
      resourceType,
      createdAt: Date.now(),
    });
    this.tokenByUrl.set(resolvedUrl, token);
    return this.buildProxyUrl(token);
  }

  get(token: string): DomResourceEntry | null {
    return this.byToken.get(token) ?? null;
  }

  clear(): void {
    this.byToken.clear();
    this.tokenByUrl.clear();
  }

  private buildProxyUrl(token: string): string {
    return `/api/headless/dom/resource?hsid=${encodeURIComponent(this.sessionId)}&r=${encodeURIComponent(token)}`;
  }
}

const STRIPPED_TAGS = new Set([
  'script',
  'noscript',
  'base',
  'object',
  'embed',
  'applet',
]);

const URL_ATTRS = new Set([
  'href',
  'src',
  'poster',
  'data',
  'action',
  'formaction',
  'xlink:href',
  'background',
]);

const ALLOWED_DATA_URI_RE =
  /^data:(image\/(png|jpeg|jpg|gif|webp|avif|apng|bmp|tiff|svg\+xml|x-icon|vnd\.microsoft\.icon)|font\/(woff|woff2|ttf|otf|sfnt|collection)|application\/(font-woff2?|font-sfnt|x-font-woff|x-font-ttf|vnd\.ms-fontobject))[;,]/i;

const UNSAFE_SCHEME_RE = /^\s*(javascript|vbscript|file|chrome|chrome-extension|devtools):/i;

function resolveHttpUrl(raw: string, baseUrl: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (trimmed.startsWith('/api/headless/dom/resource?')) return null;
  if (UNSAFE_SCHEME_RE.test(trimmed)) return null;
  if (/^data:/i.test(trimmed)) {
    return ALLOWED_DATA_URI_RE.test(trimmed) ? trimmed : null;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function guessResourceType(
  tag: string,
  rel: string | undefined,
  asAttr?: string | undefined
): DomResourceEntry['resourceType'] {
  if (tag === 'link') {
    const r = (rel || '').toLowerCase();
    const asLower = (asAttr || '').toLowerCase();
    if (r.includes('stylesheet')) return 'stylesheet';
    if (r.includes('preload') || r.includes('prefetch')) {
      if (asLower === 'style') return 'stylesheet';
      if (asLower === 'font') return 'font';
      if (asLower === 'image') return 'image';
      if (asLower === 'video' || asLower === 'audio') return 'media';
      return 'other';
    }
    if (r.includes('icon')) return 'image';
  }
  if (tag === 'img' || tag === 'image' || tag === 'source') return 'image';
  if (tag === 'video' || tag === 'audio') return 'media';
  return 'other';
}

function rewriteSrcsetForDom(
  srcset: string,
  baseUrl: string,
  store: SessionDomResourceStore
): string {
  const out: string[] = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i])) i++;
    if (i >= srcset.length) break;
    const urlStart = i;
    while (i < srcset.length && !/\s/.test(srcset[i])) i++;
    let url = srcset.slice(urlStart, i);
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
      if (url) {
        const resolved = resolveHttpUrl(url, baseUrl);
        if (resolved) {
          out.push(resolved.startsWith('data:') ? resolved : store.register(resolved, baseUrl, 'image'));
        }
      }
      continue;
    }
    while (i < srcset.length && /\s/.test(srcset[i])) i++;
    const descStart = i;
    while (i < srcset.length && srcset[i] !== ',') i++;
    const desc = srcset.slice(descStart, i).trim();
    if (i < srcset.length && srcset[i] === ',') i++;
    const resolved = resolveHttpUrl(url, baseUrl);
    if (resolved) {
      const proxied = resolved.startsWith('data:') ? resolved : store.register(resolved, baseUrl, 'image');
      out.push(desc ? `${proxied} ${desc}` : proxied);
    }
  }
  return out.join(', ');
}

function sanitizeAttrs(
  tag: string,
  rawAttrs: Record<string, string> | undefined,
  baseUrl: string,
  store: SessionDomResourceStore
): Record<string, string> | undefined {
  if (!rawAttrs) return undefined;
  const out: Record<string, string> = {};
  const rel = rawAttrs.rel;

  for (const [k, v] of Object.entries(rawAttrs)) {
    const lower = k.toLowerCase();
    // Strip inline event handlers and CSP-breaking/security attrs
    if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'integrity' || lower === 'nonce') {
      continue;
    }
    if (lower === 'sandbox' && tag === 'iframe') {
      continue;
    }
    if (lower === 'style') {
      const cappedStyle = v.length > MAX_STYLE_TEXT_CHARS ? v.slice(0, MAX_STYLE_TEXT_CHARS) : v;
      out[k] = rewriteCssUrls(cappedStyle, baseUrl, (resolved) =>
        resolved.startsWith('data:') ? resolved : store.register(resolved, baseUrl, 'image')
      );
      continue;
    }
    if (lower === 'srcset') {
      const rewritten = rewriteSrcsetForDom(v, baseUrl, store);
      if (rewritten) out[k] = rewritten;
      continue;
    }
    if (URL_ATTRS.has(lower)) {
      const trimmed = v.trim();
      if (trimmed.startsWith('#')) {
        out[k] = trimmed;
        continue;
      }
      if (tag === 'a' || tag === 'area') {
        if (UNSAFE_SCHEME_RE.test(trimmed)) continue;
        // Keep original resolved href on <a> for native hover tooltip; client intercepts click and forwards to headless page
        try {
          out[k] = new URL(trimmed, baseUrl).toString();
        } catch {
          out[k] = trimmed;
        }
        continue;
      }
      if (lower === 'action' || lower === 'formaction') {
        if (UNSAFE_SCHEME_RE.test(trimmed)) continue;
        out[k] = trimmed;
        continue;
      }
      if (tag === 'link' && lower === 'href') {
        const lowerRel = (rel || '').toLowerCase();
        if (
          lowerRel.includes('preconnect') ||
          lowerRel.includes('dns-prefetch') ||
          lowerRel.includes('manifest') ||
          lowerRel.includes('modulepreload')
        ) {
          continue;
        }
        const resolved = resolveHttpUrl(trimmed, baseUrl);
        if (!resolved) continue;
        if (resolved.startsWith('data:') && resolved.length > MAX_DATA_URI_CHARS) continue;
        out[k] = resolved.startsWith('data:')
          ? resolved
          : store.register(resolved, baseUrl, guessResourceType(tag, rel, rawAttrs.as));
        continue;
      }
      const resolved = resolveHttpUrl(trimmed, baseUrl);
      if (!resolved) continue;
      if (resolved.startsWith('data:')) {
        if (resolved.length > MAX_DATA_URI_CHARS) continue;
        out[k] = resolved;
      } else {
        const hashIdx = resolved.indexOf('#');
        const withoutHash = hashIdx === -1 ? resolved : resolved.slice(0, hashIdx);
        const hash = hashIdx === -1 ? '' : resolved.slice(hashIdx);
        out[k] = `${store.register(withoutHash, baseUrl, guessResourceType(tag, rel, rawAttrs.as))}${hash}`;
      }
      continue;
    }
    out[k] = v.length > MAX_ATTR_VALUE_CHARS ? v.slice(0, MAX_ATTR_VALUE_CHARS) : v;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeDomNode(
  node: SerializedDomNode,
  baseUrl: string,
  store: SessionDomResourceStore,
  budget?: DomBudget,
  depth = 0
): SerializedDomNode | null {
  if (budget) {
    if (budget.count >= budget.maxNodes || depth > budget.maxDepth) {
      budget.truncated = true;
      budget.omittedNodes += countSubtreeNodes(node);
      return null;
    }
  }

  if (node.k === 'tx' || node.k === 'cm') {
    if (budget) budget.count += 1;
    const maxChars = budget?.maxTextChars ?? MAX_TEXT_NODE_CHARS;
    if (node.v.length > maxChars) {
      return { ...node, v: clampText(node.v, maxChars) };
    }
    return node;
  }

  const tag = node.tag.toLowerCase();
  if (STRIPPED_TAGS.has(tag)) return null;

  if (tag === 'meta') {
    const equiv = (node.attrs?.['http-equiv'] || '').toLowerCase();
    if (equiv === 'refresh' || equiv === 'content-security-policy') {
      return null;
    }
  }

  if (budget) budget.count += 1;

  if (tag === 'style') {
    const rewrittenChildren: SerializedDomNode[] = [];
    if (Array.isArray(node.children)) {
      for (const ch of node.children) {
        if (ch.k === 'tx') {
          if (budget && budget.count >= budget.maxNodes) {
            budget.truncated = true;
            budget.omittedNodes += 1;
            continue;
          }
          if (budget) budget.count += 1;
          const capped = ch.v.length > MAX_STYLE_TEXT_CHARS ? ch.v.slice(0, MAX_STYLE_TEXT_CHARS) : ch.v;
          const css = rewriteCssUrls(capped, baseUrl, (resolved) =>
            resolved.startsWith('data:') ? resolved : store.register(resolved, baseUrl, 'other')
          );
          rewrittenChildren.push({ k: 'tx', id: ch.id, v: css });
        }
      }
    }
    return {
      k: 'el',
      id: node.id,
      tag: 'style',
      attrs: sanitizeAttrs('style', node.attrs, baseUrl, store),
      children: rewrittenChildren,
    };
  }

  const out: Extract<SerializedDomNode, { k: 'el' }> = {
    k: 'el',
    id: node.id,
    tag: node.tag,
    ...(node.ns ? { ns: node.ns } : {}),
    ...(node.val !== undefined ? { val: node.val.slice(0, MAX_ATTR_VALUE_CHARS) } : {}),
    ...(node.chk !== undefined ? { chk: node.chk } : {}),
    ...(node.sel !== undefined ? { sel: node.sel } : {}),
    ...(node.st !== undefined ? { st: node.st } : {}),
    ...(node.sl !== undefined ? { sl: node.sl } : {}),
    ...(node.canvas ? { canvas: node.canvas } : {}),
  };

  const attrs = sanitizeAttrs(tag, node.attrs, baseUrl, store);
  if (attrs) out.attrs = attrs;

  if (node.iframe) {
    const iframeBase = node.iframe.src || baseUrl;
    out.iframe = {
      src: node.iframe.src,
      host: node.iframe.host,
      crossOrigin: node.iframe.crossOrigin,
      ...(node.iframe.head
        ? {
            head: node.iframe.head
              .map((c) => sanitizeDomNode(c, iframeBase, store, budget, depth + 1))
              .filter((c): c is SerializedDomNode => c !== null),
          }
        : {}),
      ...(node.iframe.children
        ? {
            children: node.iframe.children
              .map((c) => sanitizeDomNode(c, iframeBase, store, budget, depth + 1))
              .filter((c): c is SerializedDomNode => c !== null),
          }
        : {}),
    };
  }

  if (Array.isArray(node.children)) {
    const cleanChildren: SerializedDomNode[] = [];
    for (const ch of node.children) {
      const clean = sanitizeDomNode(ch, baseUrl, store, budget, depth + 1);
      if (clean) cleanChildren.push(clean);
    }
    if (cleanChildren.length > 0) out.children = cleanChildren;
  }

  if (Array.isArray(node.shadow)) {
    const cleanShadow: SerializedDomNode[] = [];
    for (const ch of node.shadow) {
      const clean = sanitizeDomNode(ch, baseUrl, store, budget, depth + 1);
      if (clean) cleanShadow.push(clean);
    }
    if (cleanShadow.length > 0) out.shadow = cleanShadow;
  }

  return out;
}

export function sanitizeDomSnapshot(
  raw: DomMirrorSnapshot,
  store: SessionDomResourceStore,
  closedShadowCount = 0,
  limits?: DomSanitizeLimits
): DomMirrorSnapshot {
  const baseUrl = raw.baseUrl || raw.url || 'about:blank';
  const budget = createBudget(limits, MAX_SERIALIZED_NODES_PER_SNAPSHOT);
  const head = (raw.head || [])
    .map((n) => sanitizeDomNode(n, baseUrl, store, budget, 1))
    .filter((n): n is SerializedDomNode => n !== null);
  const body = raw.body ? sanitizeDomNode(raw.body, baseUrl, store, budget, 1) : null;

  const priorOmitted = raw.stats.omittedNodes ?? 0;
  const totalOmitted = priorOmitted + budget.omittedNodes;
  const truncated = Boolean(raw.stats.truncated || budget.truncated);

  return {
    ...raw,
    head,
    body,
    stats: {
      ...raw.stats,
      nodeCount: budget.count,
      closedShadowCount,
      maxNodes: budget.maxNodes,
      ...(truncated ? { truncated: true, omittedNodes: totalOmitted } : {}),
    },
  };
}

export function sanitizeDomDelta(
  raw: DomMirrorDelta,
  baseUrl: string,
  store: SessionDomResourceStore,
  limits?: DomSanitizeLimits
): DomMirrorDelta {
  const budget = createBudget(limits, MAX_SERIALIZED_NODES_PER_DELTA);
  const cleanOps: DomDeltaOp[] = [];
  for (const op of raw.ops || []) {
    if (op.op === 'add') {
      const cleanNode = sanitizeDomNode(op.node, baseUrl, store, budget, 0);
      if (cleanNode) {
        cleanOps.push({ ...op, node: cleanNode });
      }
      continue;
    }
    if (op.op === 'shadow') {
      const cleanChildren = op.children
        .map((c) => sanitizeDomNode(c, baseUrl, store, budget, 0))
        .filter((c): c is SerializedDomNode => c !== null);
      cleanOps.push({ op: 'shadow', id: op.id, children: cleanChildren });
      continue;
    }
    if (op.op === 'tx') {
      cleanOps.push({ op: 'tx', id: op.id, v: clampText(op.v, budget.maxTextChars) });
      continue;
    }
    if (op.op === 'attr') {
      const lower = op.name.toLowerCase();
      if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'integrity' || lower === 'nonce') {
        continue;
      }
      if (op.value !== null) {
        if (lower === 'style') {
          const capped =
            op.value.length > MAX_STYLE_TEXT_CHARS
              ? op.value.slice(0, MAX_STYLE_TEXT_CHARS)
              : op.value;
          cleanOps.push({
            op: 'attr',
            id: op.id,
            name: op.name,
            value: rewriteCssUrls(capped, baseUrl, (resolved) =>
              resolved.startsWith('data:') ? resolved : store.register(resolved, baseUrl, 'image')
            ),
          });
          continue;
        }
        if (lower === 'srcset') {
          cleanOps.push({
            op: 'attr',
            id: op.id,
            name: op.name,
            value: rewriteSrcsetForDom(op.value, baseUrl, store),
          });
          continue;
        }
        if (URL_ATTRS.has(lower)) {
          const trimmed = op.value.trim();
          if (UNSAFE_SCHEME_RE.test(trimmed)) {
            cleanOps.push({ op: 'attr', id: op.id, name: op.name, value: null });
            continue;
          }
          if (!trimmed.startsWith('#') && !/^data:/i.test(trimmed)) {
            const resolved = resolveHttpUrl(trimmed, baseUrl);
            if (resolved) {
              cleanOps.push({
                op: 'attr',
                id: op.id,
                name: op.name,
                value: store.register(resolved, baseUrl, 'other'),
              });
              continue;
            }
          } else if (/^data:/i.test(trimmed) && trimmed.length > MAX_DATA_URI_CHARS) {
            cleanOps.push({ op: 'attr', id: op.id, name: op.name, value: null });
            continue;
          }
        }
        if (op.value.length > MAX_ATTR_VALUE_CHARS) {
          cleanOps.push({
            op: 'attr',
            id: op.id,
            name: op.name,
            value: op.value.slice(0, MAX_ATTR_VALUE_CHARS),
          });
          continue;
        }
      }
      cleanOps.push(op);
      continue;
    }
    cleanOps.push(op);
  }
  const truncated = Boolean(raw.stats?.truncated || budget.truncated);
  const totalOmitted = (raw.stats?.omittedNodes ?? 0) + budget.omittedNodes;
  return {
    ...raw,
    ops: cleanOps,
    stats: {
      ...raw.stats,
      maxNodes: MAX_SERIALIZED_NODES_PER_SNAPSHOT,
      ...(truncated ? { truncated: true, omittedNodes: totalOmitted } : {}),
    },
  };
}

/**
 * In-page DOM Mirror runtime injected into the headless browser page.
 * Captures initial DOM snapshot + Open Shadow DOM + live form states,
 * then streams batched incremental MutationObserver deltas to Node via binding.
 */
export const DOM_MIRROR_INPAGE_SCRIPT = `
(function() {
  if (window.__hzDomMirror && window.__hzDomMirror.__installed) return;

  var MAX_NODES = ${MAX_SERIALIZED_NODES_PER_SNAPSHOT};
  var MAX_DELTA_NODES = ${MAX_SERIALIZED_NODES_PER_DELTA};
  var MAX_DEPTH = ${MAX_DOM_DEPTH};
  var MAX_TEXT_CHARS = ${MAX_TEXT_NODE_CHARS};
  var MAX_OPS = ${MAX_DELTA_OPS_PER_BATCH};
  var THROTTLE_MS = ${DOM_DELTA_THROTTLE_MS};
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var MATH_NS = 'http://www.w3.org/1998/Math/MathML';
  var SKIP_TAGS = { SCRIPT: 1, NOSCRIPT: 1, BASE: 1, OBJECT: 1, EMBED: 1, APPLET: 1 };

  var nodeToId = new WeakMap();
  var prevNodeToId = null;
  var idToNode = new Map();
  var observedRoots = new WeakSet();
  var observers = [];
  var nextId = 1;
  var version = 1;
  var active = false;
  var nodeCount = 0;
  var stats = {
    nodeCount: 0,
    openShadowCount: 0,
    closedShadowCount: 0,
    iframeCount: 0,
    crossOriginIframeCount: 0,
    canvasCount: 0,
    videoCount: 0,
    truncated: false,
    omittedNodes: 0,
    maxNodes: MAX_NODES
  };
  var pendingOps = [];
  var flushTimer = null;
  var scrollTimer = null;
  var needsFullReset = false;
  var suppressScrollEchoUntil = 0;

  function assignId(node) {
    var existing = nodeToId.get(node);
    if (existing) return existing;
    var reused = prevNodeToId ? prevNodeToId.get(node) : 0;
    var id = reused || nextId++;
    nodeToId.set(node, id);
    idToNode.set(id, node);
    return id;
  }

  function releaseSubtreeIds(node) {
    if (!node) return;
    var id = nodeToId.get(node);
    if (id) {
      idToNode.delete(id);
      nodeToId.delete(node);
    }
    if (node.shadowRoot) {
      releaseSubtreeIds(node.shadowRoot);
    }
    var ch = node.childNodes;
    if (ch) {
      for (var i = 0; i < ch.length; i++) {
        releaseSubtreeIds(ch[i]);
      }
    }
  }

  function getAttrs(el) {
    var list = el.attributes;
    if (!list || list.length === 0) return undefined;
    var out = {};
    var hasAny = false;
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      var name = a.name;
      if (!name) continue;
      var lower = name.toLowerCase();
      if (lower.indexOf('on') === 0) continue;
      out[name] = a.value;
      hasAny = true;
    }
    return hasAny ? out : undefined;
  }

  function observeRoot(root) {
    if (!active || !root || observedRoots.has(root)) return;
    observedRoots.add(root);
    try {
      var mo = new MutationObserver(onMutations);
      mo.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true
      });
      observers.push(mo);
    } catch (_e) {}
  }

  function serializeNode(node, budget, depth) {
    if (!node) return null;
    var curDepth = depth || 0;
    var limit = budget.limit || MAX_NODES;
    if (budget.count >= limit || curDepth > MAX_DEPTH) {
      budget.truncated = true;
      budget.omitted = (budget.omitted || 0) + 1;
      return null;
    }
    if (node.nodeType === 3) {
      var tx = node.nodeValue || '';
      if (!tx) return null;
      if (tx.length > MAX_TEXT_CHARS) {
        var parentTag = node.parentNode && node.parentNode.tagName ? node.parentNode.tagName.toUpperCase() : '';
        if (parentTag !== 'STYLE') {
          tx = tx.slice(0, MAX_TEXT_CHARS) + '…';
        }
      }
      budget.count++;
      return { k: 'tx', id: assignId(node), v: tx };
    }
    if (node.nodeType === 8) {
      // Skip comments for smaller payloads
      return null;
    }
    if (node.nodeType !== 1) return null;

    var tag = (node.tagName || '').toUpperCase();
    if (!tag || SKIP_TAGS[tag]) return null;

    budget.count++;
    var id = assignId(node);
    var out = {
      k: 'el',
      id: id,
      tag: node.localName || tag.toLowerCase()
    };

    if (node.namespaceURI === SVG_NS) out.ns = 'svg';
    else if (node.namespaceURI === MATH_NS) out.ns = 'math';

    var attrs = getAttrs(node);
    if (attrs) out.attrs = attrs;

    if (tag === 'INPUT') {
      var itype = (node.type || '').toLowerCase();
      if (itype === 'checkbox' || itype === 'radio') out.chk = Boolean(node.checked);
      else if (itype !== 'password' && itype !== 'file') out.val = node.value || '';
    } else if (tag === 'TEXTAREA') {
      out.val = node.value || '';
    } else if (tag === 'SELECT') {
      out.sel = node.selectedIndex;
    }

    if (node.scrollTop) out.st = Math.round(node.scrollTop);
    if (node.scrollLeft) out.sl = Math.round(node.scrollLeft);

    if (tag === 'CANVAS') {
      stats.canvasCount++;
      var crect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
      out.canvas = {
        w: Math.round((crect && crect.width) || node.width || 300),
        h: Math.round((crect && crect.height) || node.height || 150)
      };
      return out;
    }

    if (tag === 'VIDEO' || tag === 'AUDIO') {
      stats.videoCount++;
    }

    if (tag === 'IFRAME') {
      stats.iframeCount++;
      var iframeSrc = node.getAttribute('src') || '';
      var host = '';
      var resolvedSrc = iframeSrc;
      try {
        var u = new URL(iframeSrc || 'about:blank', document.baseURI);
        resolvedSrc = u.toString();
        host = u.host;
      } catch (_e) {}
      var crossOrigin = false;
      var iframeInfo = { src: resolvedSrc, host: host, crossOrigin: false };
      try {
        var cd = node.contentDocument;
        if (cd && cd.body && cd.location && cd.location.href !== 'about:blank') {
          var fHead = [];
          if (cd.head) {
            for (var hi = 0; hi < cd.head.childNodes.length; hi++) {
              var sh = serializeNode(cd.head.childNodes[hi], budget, curDepth + 1);
              if (sh) fHead.push(sh);
            }
          }
          var fBody = [];
          for (var bi = 0; bi < cd.body.childNodes.length; bi++) {
            var sb = serializeNode(cd.body.childNodes[bi], budget, curDepth + 1);
            if (sb) fBody.push(sb);
          }
          iframeInfo.head = fHead;
          iframeInfo.children = fBody;
        } else if (iframeSrc && iframeSrc !== 'about:blank') {
          crossOrigin = true;
        }
      } catch (_err) {
        crossOrigin = true;
      }
      if (crossOrigin) stats.crossOriginIframeCount++;
      iframeInfo.crossOrigin = crossOrigin;
      out.iframe = iframeInfo;
      return out;
    }

    if (node.shadowRoot) {
      stats.openShadowCount++;
      observeRoot(node.shadowRoot);
      var shadowChildren = [];
      var sNodes = node.shadowRoot.childNodes;
      for (var si = 0; si < sNodes.length; si++) {
        var sn = serializeNode(sNodes[si], budget, curDepth + 1);
        if (sn) shadowChildren.push(sn);
      }
      if (shadowChildren.length > 0) out.shadow = shadowChildren;
    }

    var children = [];
    var cNodes = node.childNodes;
    for (var ci = 0; ci < cNodes.length; ci++) {
      var cn = serializeNode(cNodes[ci], budget, curDepth + 1);
      if (cn) children.push(cn);
    }
    if (children.length > 0) out.children = children;

    return out;
  }

  function buildSnapshot() {
    var t0 = performance.now();
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingOps = [];
    needsFullReset = false;
    prevNodeToId = nodeToId;
    idToNode = new Map();
    nodeToId = new WeakMap();
    stats = {
      nodeCount: 0,
      openShadowCount: 0,
      closedShadowCount: 0,
      iframeCount: 0,
      crossOriginIframeCount: 0,
      canvasCount: 0,
      videoCount: 0,
      truncated: false,
      omittedNodes: 0,
      maxNodes: MAX_NODES
    };
    var budget = { count: 0, limit: MAX_NODES, omitted: 0, truncated: false };

    var htmlEl = document.documentElement;
    var htmlAttrs = htmlEl ? (getAttrs(htmlEl) || {}) : {};
    var headList = [];
    if (document.head) {
      var hNodes = document.head.childNodes;
      for (var i = 0; i < hNodes.length; i++) {
        var hn = serializeNode(hNodes[i], budget, 1);
        if (hn) headList.push(hn);
      }
    }
    var bodySnap = document.body ? serializeNode(document.body, budget, 1) : null;
    if (document.head) assignId(document.head);
    prevNodeToId = null;

    stats.nodeCount = budget.count;
    if (budget.truncated) {
      stats.truncated = true;
      stats.omittedNodes = budget.omitted;
    }
    nodeCount = budget.count;

    var dt = '';
    if (document.doctype && document.doctype.name) {
      dt = '<!DOCTYPE ' + document.doctype.name + '>';
    }

    var activeNodeId = null;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement !== document.documentElement) {
      activeNodeId = nodeToId.get(document.activeElement) || null;
    }

    var snap = {
      version: version++,
      url: location.href,
      title: document.title || '',
      baseUrl: document.baseURI || location.href,
      doctype: dt,
      htmlAttrs: htmlAttrs,
      head: headList,
      body: bodySnap,
      scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) },
      viewport: { width: window.innerWidth || 1280, height: window.innerHeight || 760 },
      activeNodeId: activeNodeId,
      stats: Object.assign({}, stats, { initialMs: Math.round((performance.now() - t0) * 10) / 10 })
    };

    if (document.documentElement) observeRoot(document.documentElement);
    return snap;
  }

  function pushOp(op) {
    if (!active) return;
    if (needsFullReset) return;
    // Coalesce repeated attr/tx/prop/scroll updates on the same target to shrink traffic
    if (op.op === 'attr' || op.op === 'tx' || op.op === 'scroll' || op.op === 'focus') {
      for (var i = pendingOps.length - 1; i >= 0; i--) {
        var prev = pendingOps[i];
        if (prev.op === op.op) {
          if (op.op === 'attr' && prev.id === op.id && prev.name === op.name) {
            pendingOps[i] = op;
            scheduleFlush();
            return;
          }
          if (op.op === 'tx' && prev.id === op.id) {
            pendingOps[i] = op;
            scheduleFlush();
            return;
          }
          if (op.op === 'scroll' && prev.id === op.id) {
            pendingOps[i] = op;
            scheduleFlush();
            return;
          }
          if (op.op === 'focus') {
            pendingOps[i] = op;
            scheduleFlush();
            return;
          }
        }
      }
    }
    pendingOps.push(op);
    if (pendingOps.length > MAX_OPS) {
      needsFullReset = true;
      pendingOps = [];
    }
    scheduleFlush();
  }

  function emit(kind, payload) {
    try {
      if (typeof window.__hzDomEmit === 'function') {
        window.__hzDomEmit(JSON.stringify({ kind: kind, payload: payload }));
      }
    } catch (_e) {}
  }

  function flushDeltas() {
    flushTimer = null;
    if (!active) return;
    if (needsFullReset) {
      needsFullReset = false;
      pendingOps = [];
      emit('snapshot', buildSnapshot());
      return;
    }
    if (pendingOps.length === 0) return;
    var ops = pendingOps;
    pendingOps = [];
    stats.nodeCount = idToNode.size;
    emit('delta', {
      version: version++,
      ops: ops,
      stats: Object.assign({}, stats)
    });
  }

  function scheduleFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(flushDeltas, THROTTLE_MS);
  }

  function nextExistingSiblingId(node) {
    var cur = node.nextSibling;
    while (cur) {
      var sid = nodeToId.get(cur);
      if (sid) return sid;
      cur = cur.nextSibling;
    }
    return null;
  }

  function onMutations(mutations) {
    if (!active || needsFullReset) return;
    var t0 = performance.now();
    var deltaBudget = { count: 0, limit: MAX_DELTA_NODES, omitted: 0, truncated: false };
    for (var i = 0; i < mutations.length; i++) {
      var m = mutations[i];
      var target = m.target;
      var inShadow = false;
      var hostNode = target;
      if (target && target.nodeType === 11 && target.host) {
        inShadow = true;
        hostNode = target.host;
      }

      if (m.type === 'attributes') {
        var elId = nodeToId.get(target);
        if (!elId) continue;
        var attrName = m.attributeName;
        if (!attrName || attrName.toLowerCase().indexOf('on') === 0) continue;
        var val = target.getAttribute ? target.getAttribute(attrName) : null;
        pushOp({ op: 'attr', id: elId, name: attrName, value: val });
      } else if (m.type === 'characterData') {
        var txId = nodeToId.get(target);
        if (txId) {
          var nextTx = target.nodeValue || '';
          if (nextTx.length > MAX_TEXT_CHARS) {
            var pTag = target.parentNode && target.parentNode.tagName ? target.parentNode.tagName.toUpperCase() : '';
            if (pTag !== 'STYLE') nextTx = nextTx.slice(0, MAX_TEXT_CHARS) + '…';
          }
          pushOp({ op: 'tx', id: txId, v: nextTx });
        } else if (target.parentNode && target.parentNode.nodeType === 1) {
          var pId = nodeToId.get(target.parentNode);
          if (pId) {
            var newTx = serializeNode(target, deltaBudget, 0);
            if (newTx) pushOp({ op: 'add', parentId: pId, beforeId: nextExistingSiblingId(target), node: newTx });
          }
        }
      } else if (m.type === 'childList') {
        if (!hostNode || (hostNode.nodeType !== 1 && hostNode.nodeType !== 11)) continue;
        var parentId = nodeToId.get(hostNode);
        if (!parentId) continue;
        var removed = m.removedNodes;
        for (var r = 0; r < removed.length; r++) {
          var rn = removed[r];
          var rid = nodeToId.get(rn);
          if (rid) {
            pushOp({ op: 'rm', id: rid });
            releaseSubtreeIds(rn);
          }
        }
        var added = m.addedNodes;
        for (var a = 0; a < added.length; a++) {
          var an = added[a];
          if (deltaBudget.count >= deltaBudget.limit) {
            deltaBudget.truncated = true;
            deltaBudget.omitted += 1;
            continue;
          }
          var ser = serializeNode(an, deltaBudget, 0);
          if (ser) {
            pushOp({
              op: 'add',
              parentId: parentId,
              inShadow: inShadow || undefined,
              beforeId: nextExistingSiblingId(an),
              node: ser
            });
          }
        }
      }
      if (needsFullReset) break;
    }
    if (deltaBudget.truncated) {
      stats.truncated = true;
      stats.omittedNodes = (stats.omittedNodes || 0) + deltaBudget.omitted;
    }
    // Re-snapshot and prune when long-running SPAs grow the tracked map well beyond MAX_NODES
    if (idToNode.size > MAX_NODES * 1.2) {
      needsFullReset = true;
      pendingOps = [];
      scheduleFlush();
    }
    stats.lastDeltaMs = Math.round((performance.now() - t0) * 10) / 10;
  }

  function onInputOrChange(e) {
    if (!active) return;
    var el = e.target;
    if (!el || el.nodeType !== 1) return;
    var id = nodeToId.get(el);
    if (!id) return;
    var tag = el.tagName.toUpperCase();
    if (tag === 'INPUT') {
      var itype = (el.type || '').toLowerCase();
      if (itype === 'checkbox' || itype === 'radio') {
        pushOp({ op: 'prop', id: id, chk: Boolean(el.checked) });
      } else if (itype !== 'password' && itype !== 'file') {
        pushOp({ op: 'prop', id: id, val: el.value || '' });
      }
    } else if (tag === 'TEXTAREA') {
      pushOp({ op: 'prop', id: id, val: el.value || '' });
    } else if (tag === 'SELECT') {
      pushOp({ op: 'prop', id: id, sel: el.selectedIndex });
    }
  }

  function onFocusChange() {
    if (!active) return;
    var ae = document.activeElement;
    var id = ae && ae !== document.body && ae !== document.documentElement ? (nodeToId.get(ae) || null) : null;
    pushOp({ op: 'focus', id: id });
  }

  function onScroll(e) {
    if (!active || Date.now() < suppressScrollEchoUntil) return;
    if (scrollTimer !== null) return;
    scrollTimer = setTimeout(function() {
      scrollTimer = null;
      var t = e.target;
      if (!t || t === document || t === document.documentElement || t === document.body) {
        pushOp({ op: 'scroll', id: null, x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) });
      } else if (t.nodeType === 1) {
        var id = nodeToId.get(t);
        if (id) {
          pushOp({ op: 'scroll', id: id, x: Math.round(t.scrollLeft || 0), y: Math.round(t.scrollTop || 0) });
        }
      }
    }, 64);
  }

  function detachObservers() {
    for (var i = 0; i < observers.length; i++) {
      try { observers[i].disconnect(); } catch (_e) {}
    }
    observers = [];
    observedRoots = new WeakSet();
  }

  function setNativeValue(el, value) {
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  window.__hzDomMirror = {
    __installed: true,
    start: function() {
      active = true;
      detachObservers();
      document.addEventListener('input', onInputOrChange, true);
      document.addEventListener('change', onInputOrChange, true);
      document.addEventListener('focusin', onFocusChange, true);
      document.addEventListener('scroll', onScroll, true);
      var snap = buildSnapshot();
      return snap;
    },
    stop: function() {
      active = false;
      detachObservers();
      if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
      if (scrollTimer !== null) { clearTimeout(scrollTimer); scrollTimer = null; }
      pendingOps = [];
      document.removeEventListener('input', onInputOrChange, true);
      document.removeEventListener('change', onInputOrChange, true);
      document.removeEventListener('focusin', onFocusChange, true);
      document.removeEventListener('scroll', onScroll, true);
    },
    snapshot: function() {
      return buildSnapshot();
    },
    getNodePoint: function(id, relX, relY) {
      var node = idToNode.get(id);
      if (!node || !node.getBoundingClientRect) return null;
      try {
        if (node.scrollIntoView) {
          var pre = node.getBoundingClientRect();
          if (pre.bottom < 0 || pre.top > window.innerHeight || pre.right < 0 || pre.left > window.innerWidth) {
            node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          }
        }
        var rect = node.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return null;
        var rx = typeof relX === 'number' ? Math.max(0, Math.min(1, relX)) : 0.5;
        var ry = typeof relY === 'number' ? Math.max(0, Math.min(1, relY)) : 0.5;
        return {
          x: Math.round(rect.left + rect.width * rx),
          y: Math.round(rect.top + rect.height * ry)
        };
      } catch (_e) {
        return null;
      }
    },
    clickNode: function(id, button, clickCount, modifiers) {
      var node = idToNode.get(id);
      if (!node) return false;
      try {
        if (node.focus) node.focus({ preventScroll: true });
        if (button === 'right') {
          node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        } else {
          node.click();
          if (clickCount >= 2) {
            node.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
          }
        }
        return true;
      } catch (_e) {
        return false;
      }
    },
    applyInput: function(id, payload) {
      var node = idToNode.get(id);
      if (!node || node.nodeType !== 1) return false;
      var tag = node.tagName.toUpperCase();
      try {
        if (tag === 'INPUT') {
          var itype = (node.type || '').toLowerCase();
          if (itype === 'checkbox' || itype === 'radio') {
            var nextChk = Boolean(payload.checked);
            if (node.checked !== nextChk) {
              node.checked = nextChk;
              node.dispatchEvent(new Event('input', { bubbles: true }));
              node.dispatchEvent(new Event('change', { bubbles: true }));
            }
          } else {
            var nextVal = typeof payload.value === 'string' ? payload.value : '';
            setNativeValue(node, nextVal);
            node.dispatchEvent(new Event('input', { bubbles: true }));
            node.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return true;
        }
        if (tag === 'TEXTAREA') {
          setNativeValue(node, typeof payload.value === 'string' ? payload.value : '');
          node.dispatchEvent(new Event('input', { bubbles: true }));
          node.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        if (tag === 'SELECT' && typeof payload.selectedIndex === 'number') {
          node.selectedIndex = payload.selectedIndex;
          node.dispatchEvent(new Event('input', { bubbles: true }));
          node.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        return false;
      } catch (_e) {
        return false;
      }
    },
    focusNode: function(id) {
      if (id === null) {
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        return true;
      }
      var node = idToNode.get(id);
      if (node && node.focus) {
        try { node.focus({ preventScroll: true }); return true; } catch (_e) {}
      }
      return false;
    },
    scrollNode: function(id, x, y) {
      suppressScrollEchoUntil = Date.now() + 180;
      if (id === null) {
        window.scrollTo(x, y);
        return true;
      }
      var node = idToNode.get(id);
      if (node) {
        node.scrollLeft = x;
        node.scrollTop = y;
        return true;
      }
      return false;
    }
  };
})();
`;
