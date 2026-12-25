import { Activity, Camera, Film, Loader2, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildHeadlessWsUrl,
  type DomDeltaOp,
  type DomMirrorDelta,
  type DomMirrorSnapshot,
  type DomMirrorStats,
  type HeadlessDiagnosticEntry,
  type HeadlessRenderMode,
  type HeadlessServerEvent,
  type HeadlessTabSnapshot,
  type SerializedDomNode,
} from '../core/headlessClient';

interface HeadlessDomViewportProps {
  sessionId: string;
  htabId: string;
  engineLabel: string;
  isActive: boolean;
  isLoading: boolean;
  blockHeavyMedia: boolean;
  canSwitchToScreenshot?: boolean;
  onStateUpdate: (
    tab: HeadlessTabSnapshot,
    cookieCount: number,
    blockHeavyMedia: boolean
  ) => void;
  onToggleBlockMedia: (enabled: boolean) => void;
  onSwitchRenderMode?: (mode: HeadlessRenderMode) => void;
  onNavStart?: () => void;
  onError: (message: string) => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
const SAFE_ATTR_RE = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;
const MAX_RENDERED_NODES = 12_500;
const MAX_RENDERED_DEPTH = 96;

const FORWARD_SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

function mapMouseButton(button: number): 'left' | 'right' | 'middle' {
  if (button === 2) return 'right';
  if (button === 1) return 'middle';
  return 'left';
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function setSafeAttribute(el: Element, name: string, value: string): void {
  const lower = name.toLowerCase();
  if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'integrity' || lower === 'nonce') {
    return;
  }
  if (!SAFE_ATTR_RE.test(name)) return;
  try {
    if (lower === 'xlink:href') {
      el.setAttributeNS('http://www.w3.org/1999/xlink', name, value);
    } else {
      el.setAttribute(name, value);
    }
  } catch {
    // ignore invalid attribute names/values
  }
}

function canAcceptChildren(node: Node): node is Element | DocumentFragment {
  return node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.DOCUMENT_FRAGMENT_NODE;
}

function canBeAppended(node: Node): boolean {
  return (
    node.nodeType === Node.ELEMENT_NODE ||
    node.nodeType === Node.TEXT_NODE ||
    node.nodeType === Node.COMMENT_NODE
  );
}

export function HeadlessDomViewport({
  sessionId,
  htabId,
  engineLabel,
  isActive,
  isLoading,
  blockHeavyMedia,
  canSwitchToScreenshot = true,
  onStateUpdate,
  onToggleBlockMedia,
  onSwitchRenderMode,
  onNavStart,
  onError,
}: HeadlessDomViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const idToNodeRef = useRef<Map<number, Node>>(new Map());
  const nodeToIdRef = useRef<WeakMap<Node, number>>(new WeakMap());
  const suppressScrollEchoUntilRef = useRef<number>(0);
  const lastMoveSentRef = useRef<number>(0);
  const isComposingRef = useRef<boolean>(false);
  const scrollTimerRef = useRef<number | null>(null);
  const inputTimersRef = useRef<Map<number, number>>(new Map());

  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [hasSnapshot, setHasSnapshot] = useState<boolean>(false);
  const [stats, setStats] = useState<DomMirrorStats | null>(null);
  const [diagnostics, setDiagnostics] = useState<HeadlessDiagnosticEntry[]>([]);
  const [diagOpen, setDiagOpen] = useState<boolean>(false);

  const onStateUpdateRef = useRef(onStateUpdate);
  onStateUpdateRef.current = onStateUpdate;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onSwitchRenderModeRef = useRef(onSwitchRenderMode);
  onSwitchRenderModeRef.current = onSwitchRenderMode;
  const onNavStartRef = useRef(onNavStart);
  onNavStartRef.current = onNavStart;
  const canSwitchToScreenshotRef = useRef(canSwitchToScreenshot);
  canSwitchToScreenshotRef.current = canSwitchToScreenshot;
  const blockHeavyMediaRef = useRef(blockHeavyMedia);
  blockHeavyMediaRef.current = blockHeavyMedia;
  const lastTabSnapRef = useRef<HeadlessTabSnapshot | null>(null);
  const navFallbackTimerRef = useRef<number | null>(null);

  const sendCommand = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const releaseSubtreeIds = useCallback((node: Node | null | undefined) => {
    if (!node) return;
    const id = nodeToIdRef.current.get(node);
    if (id !== undefined) {
      idToNodeRef.current.delete(id);
      nodeToIdRef.current.delete(node);
    }
    if (node instanceof Element && node.shadowRoot) {
      releaseSubtreeIds(node.shadowRoot);
    }
    const children = node.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      releaseSubtreeIds(children[i]);
    }
  }, []);

  const createMirroredNode = useCallback(
    (doc: Document, data: SerializedDomNode, depth = 0): Node | null => {
      if (depth > MAX_RENDERED_DEPTH || idToNodeRef.current.size >= MAX_RENDERED_NODES) {
        return null;
      }
      if (data.k === 'tx') {
        const tn = doc.createTextNode(data.v);
        idToNodeRef.current.set(data.id, tn);
        nodeToIdRef.current.set(tn, data.id);
        return tn;
      }
      if (data.k === 'cm') {
        const cn = doc.createComment(data.v);
        idToNodeRef.current.set(data.id, cn);
        nodeToIdRef.current.set(cn, data.id);
        return cn;
      }

      const tag = data.tag.toLowerCase();
      if (tag === 'script' || tag === 'noscript' || tag === 'base' || tag === 'object' || tag === 'embed') {
        return null;
      }

      // Render <canvas> honestly as a placeholder box (no screenshot pixels)
      if (tag === 'canvas') {
        const box = doc.createElement('div');
        box.setAttribute('data-hz-canvas', '1');
        const w = data.canvas?.w ?? 300;
        const h = data.canvas?.h ?? 150;
        box.style.cssText = `display:inline-flex;align-items:center;justify-content:center;flex-direction:column;gap:4px;width:${w}px;height:${h}px;max-width:100%;box-sizing:border-box;border:1px dashed rgba(128,128,128,0.45);background:rgba(128,128,128,0.08);color:rgba(100,100,100,0.95);font:11px/1.3 system-ui,sans-serif;text-align:center;padding:8px;`;
        const label = doc.createElement('span');
        label.textContent = `Canvas / WebGL (${w}×${h})`;
        const hint = doc.createElement('span');
        hint.style.cssText = 'font-size:10px;opacity:0.78;';
        hint.textContent = canSwitchToScreenshotRef.current
          ? 'Switch to Screenshot mode to view pixels'
          : 'DOM-only engine (no pixel rendering)';
        box.appendChild(label);
        box.appendChild(hint);
        idToNodeRef.current.set(data.id, box);
        nodeToIdRef.current.set(box, data.id);
        return box;
      }

      // Render <iframe> safely (same-origin mirrored sub-document or honest cross-origin note)
      if (tag === 'iframe') {
        const frameInfo = data.iframe;
        if (frameInfo && !frameInfo.crossOrigin && frameInfo.children && frameInfo.children.length > 0) {
          const innerFrame = doc.createElement('iframe');
          if (data.attrs) {
            for (const [k, v] of Object.entries(data.attrs)) {
              if (k.toLowerCase() === 'src' || k.toLowerCase() === 'sandbox') continue;
              setSafeAttribute(innerFrame, k, v);
            }
          }
          // Strictly omit allow-scripts so mirrored iframe content never runs JS on Horizon origin
          innerFrame.setAttribute('sandbox', 'allow-same-origin');
          innerFrame.setAttribute('referrerpolicy', 'no-referrer');
          innerFrame.addEventListener('load', () => {
            const subDoc = innerFrame.contentDocument;
            if (!subDoc || !subDoc.head || !subDoc.body) return;
            for (const ch of frameInfo.head ?? []) {
              const built = createMirroredNode(subDoc, ch, depth + 1);
              if (built) subDoc.head.appendChild(built);
            }
            for (const ch of frameInfo.children ?? []) {
              const built = createMirroredNode(subDoc, ch, depth + 1);
              if (built) subDoc.body.appendChild(built);
            }
          });
          idToNodeRef.current.set(data.id, innerFrame);
          nodeToIdRef.current.set(innerFrame, data.id);
          return innerFrame;
        }
        const placeholder = doc.createElement('div');
        placeholder.setAttribute('data-hz-iframe', '1');
        if (data.attrs?.class) placeholder.setAttribute('class', data.attrs.class);
        if (data.attrs?.style) placeholder.setAttribute('style', data.attrs.style);
        placeholder.style.cssText +=
          ';display:flex;align-items:center;justify-content:center;min-height:48px;border:1px dashed rgba(128,128,128,0.4);background:rgba(128,128,128,0.06);color:rgba(100,100,100,0.9);font:11px/1.3 system-ui,sans-serif;padding:8px;box-sizing:border-box;';
        placeholder.textContent = frameInfo?.host
          ? `Embedded frame (${frameInfo.host}) — cross-origin content restricted in DOM mode`
          : 'Embedded frame';
        idToNodeRef.current.set(data.id, placeholder);
        nodeToIdRef.current.set(placeholder, data.id);
        return placeholder;
      }

      let el: Element;
      if (data.ns === 'svg') {
        el = doc.createElementNS(SVG_NS, data.tag);
      } else if (data.ns === 'math') {
        el = doc.createElementNS(MATH_NS, data.tag);
      } else {
        el = doc.createElement(data.tag);
      }

      if (data.attrs) {
        for (const [k, v] of Object.entries(data.attrs)) {
          setSafeAttribute(el, k, v);
        }
      }

      if (tag === 'input') {
        const inp = el as HTMLInputElement;
        if (data.chk !== undefined) inp.checked = data.chk;
        if (data.val !== undefined) inp.value = data.val;
      } else if (tag === 'textarea' && data.val !== undefined) {
        (el as HTMLTextAreaElement).value = data.val;
      }

      idToNodeRef.current.set(data.id, el);
      nodeToIdRef.current.set(el, data.id);

      // Mirror Open Shadow DOM natively inside the sandboxed document
      if (data.shadow && data.shadow.length > 0 && 'attachShadow' in el) {
        try {
          const sr = (el as HTMLElement).attachShadow({ mode: 'open' });
          for (const ch of data.shadow) {
            const childNode = createMirroredNode(doc, ch, depth + 1);
            if (childNode) sr.appendChild(childNode);
          }
        } catch {
          // Non-attachable tag (e.g., input) — ignore cleanly
        }
      }

      if (data.children && data.children.length > 0) {
        for (const ch of data.children) {
          const childNode = createMirroredNode(doc, ch, depth + 1);
          if (childNode) el.appendChild(childNode);
        }
      }

      if (tag === 'select' && typeof data.sel === 'number') {
        (el as HTMLSelectElement).selectedIndex = data.sel;
      }

      if (typeof data.st === 'number' || typeof data.sl === 'number') {
        queueMicrotask(() => {
          if (typeof data.st === 'number') (el as HTMLElement).scrollTop = data.st;
          if (typeof data.sl === 'number') (el as HTMLElement).scrollLeft = data.sl;
        });
      }

      return el;
    },
    []
  );

  const attachDocumentListeners = useCallback(
    (doc: Document) => {
      const getNodeId = (target: EventTarget | null): number | null => {
        let cur = target as Node | null;
        while (cur) {
          const id = nodeToIdRef.current.get(cur);
          if (id) return id;
          if (cur instanceof ShadowRoot) {
            cur = cur.host;
          } else {
            cur = cur.parentNode;
          }
        }
        return null;
      };

      const isEditable = (target: EventTarget | null): target is HTMLElement => {
        if (!(target instanceof HTMLElement)) return false;
        const tag = target.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
      };

      doc.addEventListener(
        'click',
        (ev) => {
          const target = ev.target as HTMLElement | null;
          const anchor = target?.closest?.('a[href], area[href]');
          const submitBtn = target?.closest?.('button, input[type="submit"], input[type="image"]');
          // Prevent iframe from navigating or submitting directly — always execute on real headless page
          if (anchor || submitBtn) {
            ev.preventDefault();
          }
          if (
            anchor &&
            ev.button === 0 &&
            !ev.metaKey &&
            !ev.ctrlKey &&
            !ev.shiftKey &&
            !ev.altKey &&
            !anchor.hasAttribute('download')
          ) {
            const href = (anchor.getAttribute('href') || '').trim();
            if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) {
              onNavStartRef.current?.();
              if (navFallbackTimerRef.current !== null) {
                window.clearTimeout(navFallbackTimerRef.current);
              }
              navFallbackTimerRef.current = window.setTimeout(() => {
                navFallbackTimerRef.current = null;
                if (lastTabSnapRef.current) {
                  onStateUpdateRef.current(
                    { ...lastTabSnapRef.current, isLoading: false },
                    0,
                    blockHeavyMediaRef.current
                  );
                }
              }, 8000);
            }
          }

          const nodeId = getNodeId(ev.target);
          if (!nodeId) return;
          const el = ev.target instanceof Element ? ev.target : null;
          const rect = el?.getBoundingClientRect();
          const relX =
            rect && rect.width > 0
              ? Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width))
              : 0.5;
          const relY =
            rect && rect.height > 0
              ? Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height))
              : 0.5;

          // Do not double-click-toggle checkboxes/radios (change handler syncs checked state cleanly)
          if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) {
            return;
          }

          sendCommand({
            type: 'domClick',
            nodeId,
            relX,
            relY,
            button: mapMouseButton(ev.button),
            clickCount: ev.detail >= 2 ? 2 : 1,
            shift: ev.shiftKey,
            ctrl: ev.ctrlKey,
            alt: ev.altKey,
            meta: ev.metaKey,
          });
        },
        true
      );

      doc.addEventListener(
        'contextmenu',
        (ev) => {
          const nodeId = getNodeId(ev.target);
          if (!nodeId) return;
          // Allow native browser context menu for copy/select while also notifying page
          sendCommand({
            type: 'domClick',
            nodeId,
            button: 'right',
            clickCount: 1,
          });
        },
        true
      );

      doc.addEventListener(
        'submit',
        (ev) => {
          ev.preventDefault();
        },
        true
      );

      doc.addEventListener(
        'pointermove',
        (ev) => {
          if (ev.buttons === 0) return; // forward drag moves only to keep traffic light
          const now = performance.now();
          if (now - lastMoveSentRef.current < 48) return;
          const nodeId = getNodeId(ev.target);
          if (!nodeId) return;
          lastMoveSentRef.current = now;
          const el = ev.target instanceof Element ? ev.target : null;
          const rect = el?.getBoundingClientRect();
          sendCommand({
            type: 'domPointer',
            eventType: 'move',
            nodeId,
            relX: rect && rect.width > 0 ? (ev.clientX - rect.left) / rect.width : 0.5,
            relY: rect && rect.height > 0 ? (ev.clientY - rect.top) / rect.height : 0.5,
            button: mapMouseButton(ev.button),
          });
        },
        true
      );

      doc.addEventListener(
        'input',
        (ev) => {
          const target = ev.target;
          if (!(target instanceof HTMLElement)) return;
          const nodeId = getNodeId(target);
          if (!nodeId) return;
          if (target instanceof HTMLInputElement) {
            if (target.type === 'checkbox' || target.type === 'radio') return;
            const prevTimer = inputTimersRef.current.get(nodeId);
            if (prevTimer !== undefined) window.clearTimeout(prevTimer);
            const value = target.value;
            const timer = window.setTimeout(() => {
              inputTimersRef.current.delete(nodeId);
              sendCommand({ type: 'domInput', nodeId, value });
            }, 60);
            inputTimersRef.current.set(nodeId, timer);
          } else if (target instanceof HTMLTextAreaElement) {
            const prevTimer = inputTimersRef.current.get(nodeId);
            if (prevTimer !== undefined) window.clearTimeout(prevTimer);
            const value = target.value;
            const timer = window.setTimeout(() => {
              inputTimersRef.current.delete(nodeId);
              sendCommand({ type: 'domInput', nodeId, value });
            }, 60);
            inputTimersRef.current.set(nodeId, timer);
          }
        },
        true
      );

      doc.addEventListener(
        'change',
        (ev) => {
          const target = ev.target;
          const nodeId = getNodeId(target);
          if (!nodeId) return;
          if (target instanceof HTMLInputElement) {
            if (target.type === 'checkbox' || target.type === 'radio') {
              sendCommand({ type: 'domInput', nodeId, checked: target.checked });
            } else {
              sendCommand({ type: 'domInput', nodeId, value: target.value });
            }
          } else if (target instanceof HTMLTextAreaElement) {
            sendCommand({ type: 'domInput', nodeId, value: target.value });
          } else if (target instanceof HTMLSelectElement) {
            sendCommand({ type: 'domInput', nodeId, selectedIndex: target.selectedIndex });
          }
        },
        true
      );

      doc.addEventListener(
        'focusin',
        (ev) => {
          const nodeId = getNodeId(ev.target);
          if (nodeId) sendCommand({ type: 'domFocus', nodeId });
        },
        true
      );

      doc.addEventListener(
        'compositionstart',
        () => {
          isComposingRef.current = true;
        },
        true
      );

      doc.addEventListener(
        'compositionend',
        (ev) => {
          isComposingRef.current = false;
          const target = ev.target;
          const nodeId = getNodeId(target);
          if (nodeId && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
            sendCommand({ type: 'domInput', nodeId, value: target.value });
          }
        },
        true
      );

      doc.addEventListener(
        'keydown',
        (ev) => {
          if (isComposingRef.current || ev.isComposing) return;
          // Preserve Horizon global shortcuts (Ctrl/Cmd + L, T, W, R)
          if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey) {
            const lower = ev.key.toLowerCase();
            if (lower === 'l' || lower === 't' || lower === 'w' || lower === 'r') {
              return;
            }
          }
          // Keep native copy/select-all/cut/paste working in the mirrored DOM
          if ((ev.metaKey || ev.ctrlKey) && ['c', 'a', 'x', 'v'].includes(ev.key.toLowerCase())) {
            return;
          }

          const nodeId = getNodeId(ev.target);
          if (FORWARD_SPECIAL_KEYS.has(ev.key) || !isEditable(ev.target)) {
            if (FORWARD_SPECIAL_KEYS.has(ev.key)) {
              sendCommand({
                type: 'domKey',
                nodeId,
                eventType: 'down',
                key: ev.key,
                shift: ev.shiftKey,
                ctrl: ev.ctrlKey,
                alt: ev.altKey,
                meta: ev.metaKey,
              });
              sendCommand({
                type: 'domKey',
                nodeId,
                eventType: 'up',
                key: ev.key,
                shift: ev.shiftKey,
                ctrl: ev.ctrlKey,
                alt: ev.altKey,
                meta: ev.metaKey,
              });
            }
          }
        },
        true
      );

      doc.addEventListener(
        'paste',
        (ev) => {
          const text = ev.clipboardData?.getData('text/plain');
          if (!text) return;
          const nodeId = getNodeId(ev.target);
          if (nodeId) {
            sendCommand({ type: 'domPaste', nodeId, text });
          }
        },
        true
      );

      doc.addEventListener(
        'scroll',
        (ev) => {
          if (Date.now() < suppressScrollEchoUntilRef.current) return;
          if (scrollTimerRef.current !== null) return;
          const target = ev.target;
          scrollTimerRef.current = window.setTimeout(() => {
            scrollTimerRef.current = null;
            const win = doc.defaultView;
            if (!target || target === doc || target === doc.documentElement || target === doc.body) {
              if (win) {
                sendCommand({
                  type: 'domScroll',
                  nodeId: null,
                  x: Math.round(win.scrollX || 0),
                  y: Math.round(win.scrollY || 0),
                });
              }
            } else if (target instanceof HTMLElement) {
              const id = getNodeId(target);
              if (id) {
                sendCommand({
                  type: 'domScroll',
                  nodeId: id,
                  x: Math.round(target.scrollLeft || 0),
                  y: Math.round(target.scrollTop || 0),
                });
              }
            }
          }, 72);
        },
        true
      );
    },
    [sendCommand]
  );

  const applySnapshot = useCallback(
    (snapshot: DomMirrorSnapshot) => {
      const iframe = iframeRef.current;
      const doc = iframe?.contentDocument;
      if (!iframe || !doc) return;

      idToNodeRef.current.clear();
      nodeToIdRef.current = new WeakMap();

      const dt = snapshot.doctype || '<!DOCTYPE html>';
      doc.open();
      doc.write(
        `${dt}<html><head>` +
          `<meta charset="utf-8">` +
          `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none';">` +
          `</head><body></body></html>`
      );
      doc.close();

      // Apply original <html> attributes
      if (snapshot.htmlAttrs) {
        for (const [k, v] of Object.entries(snapshot.htmlAttrs)) {
          setSafeAttribute(doc.documentElement, k, v);
        }
      }

      // Mirror <head> styles, links, titles, metas
      for (const nodeData of snapshot.head) {
        const built = createMirroredNode(doc, nodeData);
        if (built) doc.head.appendChild(built);
      }

      // Mirror <body> tree directly as real DOM elements
      if (snapshot.body && snapshot.body.k === 'el') {
        const bodyData = snapshot.body;
        if (bodyData.attrs) {
          for (const [k, v] of Object.entries(bodyData.attrs)) {
            setSafeAttribute(doc.body, k, v);
          }
        }
        idToNodeRef.current.set(bodyData.id, doc.body);
        nodeToIdRef.current.set(doc.body, bodyData.id);
        for (const ch of bodyData.children ?? []) {
          const built = createMirroredNode(doc, ch);
          if (built) doc.body.appendChild(built);
        }
      }

      attachDocumentListeners(doc);

      if (snapshot.scroll && (snapshot.scroll.x || snapshot.scroll.y)) {
        suppressScrollEchoUntilRef.current = Date.now() + 200;
        doc.defaultView?.scrollTo(snapshot.scroll.x, snapshot.scroll.y);
      }

      if (snapshot.activeNodeId) {
        const activeEl = idToNodeRef.current.get(snapshot.activeNodeId);
        if (activeEl instanceof HTMLElement) {
          try {
            activeEl.focus({ preventScroll: true });
          } catch {
            // ignore
          }
        }
      }

      setHasSnapshot(true);
      setStats(snapshot.stats);
    },
    [attachDocumentListeners, createMirroredNode]
  );

  const applyDeltaOp = useCallback(
    (doc: Document, op: DomDeltaOp) => {
      switch (op.op) {
        case 'rm': {
          const target = idToNodeRef.current.get(op.id);
          if (target?.parentNode && target !== doc.documentElement && target !== doc.body) {
            target.parentNode.removeChild(target);
          }
          releaseSubtreeIds(target);
          idToNodeRef.current.delete(op.id);
          break;
        }
        case 'add': {
          const parent = idToNodeRef.current.get(op.parentId);
          if (!parent) break;
          let container: Node;
          if (op.inShadow) {
            if (!(parent instanceof Element) || !parent.shadowRoot) break;
            container = parent.shadowRoot;
          } else {
            container = parent;
          }
          if (!canAcceptChildren(container)) break;
          if (op.node.id === op.parentId) break;
          const built = createMirroredNode(doc, op.node);
          if (!built || !canBeAppended(built) || built === container || built.contains(container)) {
            break;
          }
          const beforeNode = op.beforeId ? idToNodeRef.current.get(op.beforeId) ?? null : null;
          if (beforeNode && beforeNode !== built && beforeNode.parentNode === container) {
            container.insertBefore(built, beforeNode);
          } else {
            container.appendChild(built);
          }
          break;
        }
        case 'attr': {
          const target = idToNodeRef.current.get(op.id);
          if (!(target instanceof Element)) break;
          if (op.value === null) {
            target.removeAttribute(op.name);
          } else {
            setSafeAttribute(target, op.name, op.value);
          }
          break;
        }
        case 'tx': {
          const target = idToNodeRef.current.get(op.id);
          if (target && target.nodeType === Node.TEXT_NODE) {
            target.nodeValue = op.v;
          }
          break;
        }
        case 'prop': {
          const target = idToNodeRef.current.get(op.id);
          if (!(target instanceof Element)) break;
          if (target instanceof HTMLInputElement) {
            if (typeof op.chk === 'boolean') target.checked = op.chk;
            if (typeof op.val === 'string' && doc.activeElement !== target) target.value = op.val;
          } else if (target instanceof HTMLTextAreaElement) {
            if (typeof op.val === 'string' && doc.activeElement !== target) target.value = op.val;
          } else if (target instanceof HTMLSelectElement && typeof op.sel === 'number') {
            target.selectedIndex = op.sel;
          }
          break;
        }
        case 'shadow': {
          const target = idToNodeRef.current.get(op.id);
          if (!(target instanceof HTMLElement)) break;
          let sr = target.shadowRoot;
          if (!sr) {
            try {
              sr = target.attachShadow({ mode: 'open' });
            } catch {
              break;
            }
          }
          for (let i = 0; i < sr.childNodes.length; i += 1) {
            releaseSubtreeIds(sr.childNodes[i]);
          }
          sr.innerHTML = '';
          for (const ch of op.children) {
            const built = createMirroredNode(doc, ch);
            if (built && canBeAppended(built) && built !== sr && !built.contains(sr)) {
              sr.appendChild(built);
            }
          }
          break;
        }
        case 'scroll': {
          suppressScrollEchoUntilRef.current = Date.now() + 200;
          if (op.id === null) {
            doc.defaultView?.scrollTo(op.x, op.y);
          } else {
            const target = idToNodeRef.current.get(op.id);
            if (target instanceof HTMLElement) {
              target.scrollLeft = op.x;
              target.scrollTop = op.y;
            }
          }
          break;
        }
        case 'focus': {
          if (op.id === null) return;
          const target = idToNodeRef.current.get(op.id);
          if (target instanceof HTMLElement && doc.activeElement !== target) {
            try {
              target.focus({ preventScroll: true });
            } catch {
              // ignore
            }
          }
          break;
        }
      }
    },
    [createMirroredNode, releaseSubtreeIds]
  );

  const applyDelta = useCallback(
    (delta: DomMirrorDelta) => {
      const doc = iframeRef.current?.contentDocument;
      if (!doc) return;
      for (const op of delta.ops) {
        applyDeltaOp(doc, op);
      }
      setStats(delta.stats);
    },
    [applyDeltaOp]
  );

  // Connect live WebSocket DOM Mirror channel when this tab is active
  useEffect(() => {
    if (!isActive || !sessionId || !htabId) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (cancelled) return;
      const ws = new WebSocket(buildHeadlessWsUrl(sessionId, htabId, 'dom'));
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        setWsConnected(true);
        const rect = containerRef.current?.getBoundingClientRect();
        if (rect && rect.width >= 360 && rect.height >= 320) {
          ws.send(
            JSON.stringify({
              type: 'resize',
              width: Math.min(1600, Math.round(rect.width)),
              height: Math.min(1000, Math.round(rect.height)),
            })
          );
        }
      };

      ws.onmessage = (event) => {
        if (cancelled || typeof event.data !== 'string') return;
        let msg: HeadlessServerEvent;
        try {
          msg = JSON.parse(event.data) as HeadlessServerEvent;
        } catch {
          return;
        }

        if (msg.type === 'dom_snapshot') {
          applySnapshot(msg.snapshot);
          return;
        }
        if (msg.type === 'dom_delta') {
          applyDelta(msg.delta);
          return;
        }
        if (msg.type === 'state') {
          if (navFallbackTimerRef.current !== null) {
            window.clearTimeout(navFallbackTimerRef.current);
            navFallbackTimerRef.current = null;
          }
          lastTabSnapRef.current = msg.tab;
          onStateUpdateRef.current(msg.tab, msg.cookieCount, msg.blockHeavyMedia);
          return;
        }
        if (msg.type === 'diagnostic') {
          setDiagnostics((prev) => [...prev.slice(-29), msg.entry]);
          return;
        }
        if (msg.type === 'error') {
          onErrorRef.current(msg.message);
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        setWsConnected(false);
        if (!cancelled) {
          reconnectTimer = window.setTimeout(connect, 1800);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      if (navFallbackTimerRef.current !== null) {
        window.clearTimeout(navFallbackTimerRef.current);
        navFallbackTimerRef.current = null;
      }
      for (const t of inputTimersRef.current.values()) {
        window.clearTimeout(t);
      }
      inputTimersRef.current.clear();
      if (wsRef.current) {
        const current = wsRef.current;
        wsRef.current = null;
        current.close();
      }
    };
  }, [applyDelta, applySnapshot, htabId, isActive, sessionId]);

  // Sync headless viewport dimensions to container size
  useEffect(() => {
    if (!isActive || !containerRef.current) return;
    const el = containerRef.current;
    let timer: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.min(1600, Math.max(360, Math.round(entry.contentRect.width)));
      const h = Math.min(1000, Math.max(320, Math.round(entry.contentRect.height)));
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        sendCommand({ type: 'resize', width: w, height: h });
      }, 300);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [isActive, sendCommand]);

  return (
    <div
      ref={containerRef}
      className={`relative flex h-full w-full flex-1 overflow-hidden bg-white ${
        isActive ? 'flex' : 'hidden'
      }`}
    >
      {/* Mirrored DOM lives in an isolated iframe with NO allow-scripts:
          site CSS cannot leak into Horizon UI and site JS cannot execute on Horizon origin */}
      <iframe
        ref={iframeRef}
        title={`Headless DOM viewport (${engineLabel})`}
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        className="h-full w-full flex-1 border-0 bg-white"
      />

      {!hasSnapshot && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-neutral-950/90 text-xs text-white/70">
          <Loader2 className="h-4 w-4 animate-spin text-white/80" aria-hidden="true" />
          <span>{isLoading ? 'Syncing live DOM...' : `Connecting DOM mirror (${engineLabel})...`}</span>
        </div>
      )}

      {/* Minimal monochrome corner controls */}
      <div className="absolute right-3 bottom-3 z-20 flex items-center gap-1 rounded-[4px] border border-white/[0.14] bg-neutral-950/76 p-1 shadow-[0_8px_24px_rgba(0,0,0,0.45)] backdrop-blur-xl backdrop-saturate-150">
        <span className="px-1.5 font-mono text-[10px] text-white/70">
          DOM · {engineLabel}
          {stats?.truncated ? ' · Capped' : ''}
        </span>

        <button
          type="button"
          onClick={() => onToggleBlockMedia(!blockHeavyMedia)}
          title={blockHeavyMedia ? 'Media blocked (click to allow)' : 'Block heavy media to save RAM'}
          aria-pressed={blockHeavyMedia}
          className={`flex h-6 cursor-pointer items-center gap-1 rounded-[2px] px-1.5 text-[10.5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
            blockHeavyMedia
              ? 'bg-white/[0.16] text-white'
              : 'text-white/60 hover:bg-white/[0.10] hover:text-white'
          }`}
        >
          <Film className="h-3 w-3" aria-hidden="true" />
          <span className="hidden sm:inline">{blockHeavyMedia ? 'Media Off' : 'Media On'}</span>
        </button>

        {onSwitchRenderMode && canSwitchToScreenshot && (
          <button
            type="button"
            onClick={() => onSwitchRenderMode('screenshot')}
            title="Switch to Screenshot mode"
            aria-label="Switch to Screenshot mode"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-[2px] text-white/65 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
          >
            <Camera className="h-3 w-3" />
          </button>
        )}

        <button
          type="button"
          onClick={() => sendCommand({ type: 'domRequestSnapshot' })}
          title="Refresh DOM snapshot"
          aria-label="Refresh DOM snapshot"
          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-[2px] text-white/65 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
        >
          <RefreshCw className="h-3 w-3" />
        </button>

        <button
          type="button"
          onClick={() => setDiagOpen((prev) => !prev)}
          title={wsConnected ? 'DOM Diagnostics (live)' : 'DOM Diagnostics (reconnecting)'}
          aria-expanded={diagOpen}
          className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-[2px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
            diagOpen
              ? 'bg-white/[0.16] text-white'
              : 'text-white/65 hover:bg-white/[0.10] hover:text-white'
          }`}
        >
          <Activity className="h-3 w-3" />
        </button>
      </div>

      {diagOpen && (
        <div
          role="dialog"
          aria-label="DOM rendering diagnostics"
          className="absolute right-3 bottom-12 z-20 flex max-h-72 w-80 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[6px] border border-white/[0.16] bg-neutral-950/88 text-white shadow-[0_14px_42px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.14)] backdrop-blur-2xl backdrop-saturate-150"
        >
          <div className="flex items-center justify-between border-b border-white/[0.10] px-3 py-2 text-[11px] font-medium text-white/85">
            <span>DOM Mirror · {wsConnected ? 'Live' : 'Reconnecting'}</span>
            <button
              type="button"
              onClick={() => setDiagOpen(false)}
              aria-label="Close diagnostics"
              className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-[2px] text-white/55 hover:bg-white/12 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          {stats && (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 border-b border-white/[0.08] px-3 py-2 font-mono text-[10px] text-white/65">
              <span>Nodes: <strong className="text-white/90">{stats.nodeCount}</strong></span>
              <span>Deltas: <strong className="text-white/90">{stats.deltaCount ?? 0}</strong></span>
              <span>Sent: <strong className="text-white/90">{formatBytes(stats.bytesSent)}</strong></span>
              <span>Init: <strong className="text-white/90">{stats.initialMs ?? 0} ms</strong></span>
              <span>Shadow(O/C): <strong className="text-white/90">{stats.openShadowCount}/{stats.closedShadowCount}</strong></span>
              <span>Canvas: <strong className="text-white/90">{stats.canvasCount}</strong></span>
              <span>Iframes(XO): <strong className="text-white/90">{stats.iframeCount}({stats.crossOriginIframeCount})</strong></span>
              <span>Media: <strong className="text-white/90">{stats.videoCount}</strong></span>
              {stats.truncated && (
                <span className="col-span-2 text-amber-200/90">
                  Capped: <strong className="text-amber-100">{stats.maxNodes ?? 12000}</strong> max ({stats.omittedNodes ?? 0} omitted)
                </span>
              )}
            </div>
          )}
          <div className="overflow-y-auto px-3 py-2 text-[11px]">
            {diagnostics.length === 0 ? (
              <p className="py-2 text-white/50">No events recorded yet.</p>
            ) : (
              <ul className="space-y-1.5">
                {diagnostics
                  .slice()
                  .reverse()
                  .map((entry) => (
                    <li
                      key={entry.id}
                      className="rounded-[3px] border border-white/[0.07] bg-white/[0.04] px-2 py-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] text-white/50">
                        <span className="font-mono uppercase">{entry.kind}</span>
                        {entry.originHost && (
                          <span className="truncate font-mono">{entry.originHost}</span>
                        )}
                      </div>
                      <p className="mt-0.5 break-words text-white/80">{entry.message}</p>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
