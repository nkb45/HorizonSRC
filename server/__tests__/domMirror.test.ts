import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  sanitizeDomDelta,
  sanitizeDomSnapshot,
  SessionDomResourceStore,
} from '../headless/domMirror.ts';
import {
  buildRenderModeStatuses,
  ENGINE_CAPABILITIES,
} from '../headless/engineAdapter.ts';
import { type DomConsumer, headlessManager } from '../headless/headlessManager.ts';
import type { DomMirrorDelta, DomMirrorSnapshot, SerializedDomNode } from '../headless/headlessTypes.ts';
import { attachHeadlessWebSocket } from '../headless/headlessWsServer.ts';

describe('engineAdapter & DOM sanitizer', () => {
  it('exposes explicit capabilities and render modes for chromium and obscura', () => {
    const chrModes = buildRenderModeStatuses('chromium', true, null);
    assert.equal(chrModes.dom.available, true);
    assert.equal(chrModes.screenshot.available, true);
    assert.equal(ENGINE_CAPABILITIES.chromium.shadowDomClosedDetect, true);

    const obsMissing = buildRenderModeStatuses('obscura', false, 'Obscura binary missing.');
    assert.equal(obsMissing.dom.available, false);
    assert.equal(obsMissing.screenshot.available, false);
    assert.equal(obsMissing.dom.reason, 'Obscura binary missing.');
    assert.equal(ENGINE_CAPABILITIES.obscura.shadowDomClosedDetect, false);
  });

  it('strips scripts, inline handlers, javascript URLs, and rewrites CSS/image URLs to session allowlist tokens', () => {
    const store = new SessionDomResourceStore('test-sid-1');
    const raw: DomMirrorSnapshot = {
      version: 1,
      url: 'https://example.com/page',
      title: 'Test',
      baseUrl: 'https://example.com/dir/',
      doctype: '<!DOCTYPE html>',
      htmlAttrs: { lang: 'ja' },
      head: [
        { k: 'el', id: 1, tag: 'script', children: [{ k: 'tx', id: 2, v: 'alert(1)' }] },
        {
          k: 'el',
          id: 3,
          tag: 'link',
          attrs: { rel: 'stylesheet', href: '../assets/app.css' },
        },
        {
          k: 'el',
          id: 4,
          tag: 'style',
          children: [{ k: 'tx', id: 5, v: 'body { background: url("./bg.png"); }' }],
        },
      ],
      body: {
        k: 'el',
        id: 6,
        tag: 'body',
        children: [
          {
            k: 'el',
            id: 7,
            tag: 'img',
            attrs: { src: '/img/logo.png', onerror: 'alert(2)' },
          },
          {
            k: 'el',
            id: 8,
            tag: 'a',
            attrs: { href: 'javascript:alert(3)', onclick: 'bad()' },
            children: [{ k: 'tx', id: 9, v: 'Bad Link' }],
          },
        ],
      },
      scroll: { x: 0, y: 0 },
      viewport: { width: 1280, height: 760 },
      activeNodeId: null,
      stats: {
        nodeCount: 9,
        openShadowCount: 0,
        closedShadowCount: 0,
        iframeCount: 0,
        crossOriginIframeCount: 0,
        canvasCount: 0,
        videoCount: 0,
      },
    };

    const clean = sanitizeDomSnapshot(raw, store, 0);
    // <script> must be completely stripped
    assert.equal(clean.head.some((n) => n.k === 'el' && n.tag === 'script'), false);
    const link = clean.head.find((n) => n.k === 'el' && n.tag === 'link');
    assert.ok(link && link.k === 'el');
    assert.ok(link.attrs?.href?.startsWith('/api/headless/dom/resource?hsid=test-sid-1&r='));

    const style = clean.head.find((n) => n.k === 'el' && n.tag === 'style');
    assert.ok(style && style.k === 'el' && style.children?.[0]?.k === 'tx');
    assert.ok(style.children[0].v.includes('/api/headless/dom/resource?hsid=test-sid-1&r='));

    assert.ok(clean.body && clean.body.k === 'el');
    const img = clean.body.children?.[0];
    assert.ok(img && img.k === 'el');
    assert.equal(img.attrs?.onerror, undefined);
    assert.ok(img.attrs?.src?.startsWith('/api/headless/dom/resource?hsid=test-sid-1&r='));

    const anchor = clean.body.children?.[1];
    assert.ok(anchor && anchor.k === 'el');
    assert.equal(anchor.attrs?.href, undefined);
    assert.equal(anchor.attrs?.onclick, undefined);
  });

  it('caps oversized DOM snapshots and deltas by node count, depth, and text length', () => {
    const store = new SessionDomResourceStore('test-sid-cap');
    // Build a deeply nested subtree (depth 8) and wide sibling list (20 items)
    let deep: SerializedDomNode = { k: 'tx', id: 500, v: 'A'.repeat(100) };
    for (let i = 0; i < 8; i += 1) {
      deep = { k: 'el', id: 400 + i, tag: 'div', children: [deep] };
    }
    const items: SerializedDomNode[] = Array.from({ length: 20 }, (_, i) => ({
      k: 'el',
      id: 100 + i,
      tag: 'li',
      children: [{ k: 'tx', id: 200 + i, v: `Item ${i} ${'x'.repeat(60)}` }],
    }));
    const raw: DomMirrorSnapshot = {
      version: 1,
      url: 'https://example.com/spa',
      title: 'Huge SPA',
      baseUrl: 'https://example.com/',
      doctype: '<!DOCTYPE html>',
      htmlAttrs: {},
      head: [],
      body: { k: 'el', id: 1, tag: 'body', children: [deep, ...items] },
      scroll: { x: 0, y: 0 },
      viewport: { width: 1280, height: 760 },
      activeNodeId: null,
      stats: {
        nodeCount: 50,
        openShadowCount: 0,
        closedShadowCount: 0,
        iframeCount: 0,
        crossOriginIframeCount: 0,
        canvasCount: 0,
        videoCount: 0,
      },
    };

    const capped = sanitizeDomSnapshot(raw, store, 0, {
      maxNodes: 15,
      maxDepth: 5,
      maxTextChars: 24,
    });
    assert.equal(capped.stats.truncated, true);
    assert.ok((capped.stats.omittedNodes ?? 0) > 0);
    assert.equal(capped.stats.nodeCount, 15);
    assert.equal(capped.stats.maxNodes, 15);

    const delta: DomMirrorDelta = {
      version: 2,
      ops: items.map((node) => ({ op: 'add', parentId: 1, beforeId: null, node })),
      stats: { ...raw.stats },
    };
    const cappedDelta = sanitizeDomDelta(delta, 'https://example.com/', store, {
      maxNodes: 6,
      maxDepth: 5,
      maxTextChars: 24,
    });
    assert.equal(cappedDelta.stats.truncated, true);
    assert.ok((cappedDelta.stats.omittedNodes ?? 0) > 0);
    assert.ok(cappedDelta.ops.length < items.length);
  });

  it('negotiates permessage-deflate on /headless/ws and compresses large DOM snapshots', async (t) => {
    const chrInfo = headlessManager.getStatus().engines.find((e) => e.id === 'chromium');
    if (!chrInfo?.available || !chrInfo.renderModes.dom.available) {
      t.skip(chrInfo?.unavailableReason || 'Chromium DOM Rendering unavailable');
      return;
    }

    const server = http.createServer();
    const wss = attachHeadlessWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const session = await headlessManager.createSession({ engine: 'chromium' });
    const tabSnap = await headlessManager.createTab(session.sessionId);

    try {
      const handle = headlessManager.getTab(session.sessionId, tabSnap.tabId);
      const listHtml = Array.from(
        { length: 250 },
        (_, i) => `<li class="spa-row" data-row="${i}"><span>Row ${i} — Horizon DOM Mirror Compression Check</span></li>`
      ).join('');
      await handle.tab.page.setContent(`<!doctype html><html><head><title>WS Deflate</title></head><body><ul>${listHtml}</ul></body></html>`);

      const url = `ws://127.0.0.1:${addr.port}/headless/ws?hsid=${encodeURIComponent(session.sessionId)}&htab=${encodeURIComponent(tabSnap.tabId)}&mode=dom`;
      const ws = new WebSocket(url, { perMessageDeflate: true });

      const result = await new Promise<{
        extensions: string;
        rawJsonBytes: number;
        wireBytes: number;
        nodeCount: number;
      }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WS snapshot timeout')), 10_000);
        let wireBytes = 0;

        ws.on('open', () => {
          const sock = (ws as unknown as { _socket?: { on: (e: string, cb: (buf: Buffer) => void) => void } })._socket;
          sock?.on('data', (chunk: Buffer) => {
            wireBytes += chunk.length;
          });
        });

        ws.on('message', (data) => {
          const text = data.toString('utf8');
          const parsed = JSON.parse(text) as { type: string; snapshot?: DomMirrorSnapshot };
          if (parsed.type === 'dom_snapshot' && parsed.snapshot) {
            clearTimeout(timeout);
            resolve({
              extensions: ws.extensions,
              rawJsonBytes: Buffer.byteLength(text, 'utf8'),
              wireBytes,
              nodeCount: parsed.snapshot.stats.nodeCount,
            });
          }
        });

        ws.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });

      ws.close();
      assert.ok(result.extensions.includes('permessage-deflate'), `Expected permessage-deflate, got: ${result.extensions}`);
      assert.ok(result.rawJsonBytes > 10_000, `Expected large DOM snapshot, got ${result.rawJsonBytes} bytes`);
      assert.ok(
        result.wireBytes < result.rawJsonBytes * 0.5,
        `Expected compressed wire bytes (${result.wireBytes}) < 50% of raw (${result.rawJsonBytes})`
      );
      console.log(
        `[WS_DEFLATE] nodes=${result.nodeCount} rawBytes=${result.rawJsonBytes} wireBytes=${result.wireBytes} ratio=${((result.wireBytes / result.rawJsonBytes) * 100).toFixed(1)}%`
      );
    } finally {
      await headlessManager.destroySession(session.sessionId);
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
    }
  });
});

describe('headlessManager DOM Rendering Mode (4-combination matrix)', () => {
  const status = headlessManager.getStatus();

  it('Chromium + DOM Rendering: initial snapshot, shadow DOM, canvas detection, input/click deltas, and byte comparison vs Screenshot', async (t) => {
    const chrInfo = status.engines.find((e) => e.id === 'chromium');
    if (!chrInfo?.available || !chrInfo.renderModes.dom.available) {
      t.skip(chrInfo?.unavailableReason || 'Chromium DOM Rendering unavailable');
      return;
    }

    const session = await headlessManager.createSession({ engine: 'chromium' });
    const tabSnap = await headlessManager.createTab(session.sessionId);

    const snapshots: DomMirrorSnapshot[] = [];
    const deltas: DomMirrorDelta[] = [];
    const consumer: DomConsumer = {
      onSnapshot: (s) => snapshots.push(s),
      onDelta: (d) => deltas.push(d),
      onState: () => {},
      onDiagnostic: () => {},
      onError: () => {},
    };

    try {
      const handle = headlessManager.getTab(session.sessionId, tabSnap.tabId);
      await handle.tab.page.setContent(`<!doctype html>
        <html lang="ja">
          <head><title>DOM Mirror Test</title><style>body{font-family:sans-serif;padding:24px}</style></head>
          <body>
            <h1>Horizon DOM Mirror</h1>
            <input id="name" type="text" />
            <button id="go" onclick="document.getElementById('out').textContent='HI:'+document.getElementById('name').value">Go</button>
            <div id="out">WAIT</div>
            <div id="open-host"></div>
            <div id="closed-host"></div>
            <canvas id="c" width="120" height="60"></canvas>
            <script>
              const oh = document.getElementById('open-host').attachShadow({ mode: 'open' });
              oh.innerHTML = '<p id="s-text">SHADOW_OK</p>';
              const ch = document.getElementById('closed-host').attachShadow({ mode: 'closed' });
              ch.innerHTML = '<p>HIDDEN</p>';
            </script>
          </body>
        </html>`);

      const tStart = performance.now();
      await headlessManager.attachDomConsumer(session.sessionId, tabSnap.tabId, consumer);
      const attachMs = Math.round((performance.now() - tStart) * 10) / 10;

      assert.ok(snapshots.length >= 1, 'Expected initial DOM snapshot');
      const snap = snapshots[0];
      assert.equal(snap.title, 'DOM Mirror Test');
      assert.equal(snap.stats.openShadowCount, 1);
      assert.equal(snap.stats.closedShadowCount, 1);
      assert.equal(snap.stats.canvasCount, 1);

      // Ensure no <script> leaked into mirrored snapshot
      assert.ok(snap.body && snap.body.k === 'el');
      const allSerialized = JSON.stringify(snap);
      assert.equal(allSerialized.includes('"tag":"script"'), false);

      // Find input & button node IDs from snapshot
      const findById = (node: unknown, targetId: string): number | null => {
        if (!node || typeof node !== 'object') return null;
        const n = node as { k?: string; id?: number; attrs?: Record<string, string>; children?: unknown[] };
        if (n.k === 'el' && n.attrs?.id === targetId && typeof n.id === 'number') return n.id;
        if (Array.isArray(n.children)) {
          for (const ch of n.children) {
            const found = findById(ch, targetId);
            if (found !== null) return found;
          }
        }
        return null;
      };

      const inputId = findById(snap.body, 'name');
      const btnId = findById(snap.body, 'go');
      assert.ok(inputId && btnId, 'Expected input and button node IDs in snapshot');

      // Forward DOM input + click to real Chromium JS
      await headlessManager.handleCommand(session.sessionId, tabSnap.tabId, {
        type: 'domInput',
        nodeId: inputId,
        value: 'テスト',
      });
      await headlessManager.handleCommand(session.sessionId, tabSnap.tabId, {
        type: 'domClick',
        nodeId: btnId,
      });

      // Wait briefly for throttled MutationObserver delta batch
      await new Promise((r) => setTimeout(r, 220));
      assert.ok(deltas.length >= 1, 'Expected incremental DOM delta after click');
      const deltaJson = JSON.stringify(deltas);
      assert.ok(deltaJson.includes('HI:テスト'), `Expected HI:テスト in deltas, got ${deltaJson}`);

      // Measure DOM snapshot bytes vs Screenshot JPEG bytes on the exact same page
      const shotBuf = await headlessManager.captureScreenshot(session.sessionId, tabSnap.tabId);
      const domSnapBytes = Buffer.byteLength(allSerialized, 'utf8');
      const domDeltaBytes = Buffer.byteLength(deltaJson, 'utf8');
      console.log(
        `[BENCHMARK] Chromium DOM init=${attachMs}ms snapBytes=${domSnapBytes} deltaBytes=${domDeltaBytes} screenshotJpegBytes=${shotBuf.byteLength} rssMb=${headlessManager.getStatus().memoryRssMb}`
      );
    } finally {
      await headlessManager.detachDomConsumer(session.sessionId, tabSnap.tabId, consumer);
      await headlessManager.destroySession(session.sessionId);
    }

    const after = headlessManager.getStatus();
    assert.equal(after.activeSessions, 0);
    assert.equal(after.browserRunning, false);
  });

  it('Obscura + DOM Rendering matrix check', async (t) => {
    const obsInfo = status.engines.find((e) => e.id === 'obscura');
    if (!obsInfo?.available || !obsInfo.renderModes.dom.available) {
      t.skip(obsInfo?.unavailableReason || 'Obscura binary not installed');
      return;
    }
    const session = await headlessManager.createSession({ engine: 'obscura' });
    const tabSnap = await headlessManager.createTab(session.sessionId);
    const snapshots: DomMirrorSnapshot[] = [];
    const consumer: DomConsumer = {
      onSnapshot: (s) => snapshots.push(s),
      onDelta: () => {},
      onState: () => {},
      onDiagnostic: () => {},
      onError: () => {},
    };
    try {
      await headlessManager.attachDomConsumer(session.sessionId, tabSnap.tabId, consumer);
      assert.ok(snapshots.length >= 1);
    } finally {
      await headlessManager.detachDomConsumer(session.sessionId, tabSnap.tabId, consumer);
      await headlessManager.destroySession(session.sessionId);
    }
  });

  it('classifies <link rel="preload" as="font"> as font rather than stylesheet', async () => {
    const { SessionDomResourceStore, sanitizeDomNode } = await import('../headless/domMirror.ts');
    const store = new SessionDomResourceStore('test-session');
    const sanitized = sanitizeDomNode(
      {
        k: 'el',
        id: 1,
        tag: 'head',
        children: [
          {
            k: 'el',
            id: 2,
            tag: 'link',
            attrs: {
              rel: 'preload',
              as: 'font',
              href: 'https://cdn.example.com/font.woff2',
            },
          },
          {
            k: 'el',
            id: 3,
            tag: 'link',
            attrs: {
              rel: 'preload',
              as: 'style',
              href: 'https://cdn.example.com/app.css',
            },
          },
        ],
      },
      'https://example.com/',
      store
    );
    assert.ok(sanitized && sanitized.k === 'el' && sanitized.children);
    const fontHref = (sanitized.children[0] as { attrs?: Record<string, string> }).attrs?.href || '';
    const styleHref = (sanitized.children[1] as { attrs?: Record<string, string> }).attrs?.href || '';
    const fontToken = new URL(`http://localhost${fontHref}`).searchParams.get('r') || '';
    const styleToken = new URL(`http://localhost${styleHref}`).searchParams.get('r') || '';
    assert.equal(store.get(fontToken)?.resourceType, 'font');
    assert.equal(store.get(styleToken)?.resourceType, 'stylesheet');
  });
});

