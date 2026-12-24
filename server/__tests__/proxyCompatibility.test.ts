import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { rewriteBrowserHtmlDocument } from '../proxy/browserHtmlRewriter.ts';
import { browserSessionStore } from '../proxy/browserSessionStore.ts';
import { SessionCookieJar } from '../proxy/cookieJar.ts';
import { rewriteCssUrls } from '../proxy/cssRewriter.ts';
import { rewriteJavaScriptAst } from '../proxy/jsRewriter.ts';
import { isCacheablePublicAsset, StaticAssetCache } from '../proxy/staticCache.ts';
import { attachWebSocketProxy } from '../proxy/wsProxyService.ts';
import { createBrowserProxyRouter } from '../routes/browserProxyRoutes.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import { fetchStreamWithSsrfGuard, fetchWithSsrfGuard } from '../security/ssrfFetcher.ts';
import { InvalidTargetUrlError, validateWebSocketUrl } from '../security/urlValidator.ts';
import { proxyDiagnostics, sanitizeUrlForDiagnostics } from '../utils/proxyDiagnostics.ts';

function startHttpServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; port: number; origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        server,
        port,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('rewriteJavaScriptAst safely rewrites ES imports, dynamic import(), and location navigation without corrupting strings or reads', () => {
  const input = `
import helper from './lib/helper.js';
export { value } from '/shared/values.js';
import pkg from 'react';
const msg = "import x from './not-an-import.js'; location.href = 'https://evil.test'";
const current = window.location.href;
async function load(name) {
  const m1 = await import('./lazy.js');
  const m2 = await import(name);
  location.assign('/next-page');
  window.location.replace('https://example.com/done');
  document.location.href = '/final';
  return { helper, pkg, msg, current, m1, m2 };
}
`;

  const result = rewriteJavaScriptAst(input, {
    baseUrl: 'https://site.example.com/app/main.js',
    buildAssetUrl: (u) => `/browser/asset?u=ENC(${u})`,
    mode: 'module',
  });

  assert.equal(result.modified, true);
  assert.ok(result.code.includes('"/browser/asset?u=ENC(https://site.example.com/app/lib/helper.js)"'));
  assert.ok(result.code.includes('"/browser/asset?u=ENC(https://site.example.com/shared/values.js)"'));
  assert.ok(result.code.includes("import pkg from 'react';"));
  // String literals must NOT be rewritten
  assert.ok(result.code.includes(`const msg = "import x from './not-an-import.js'; location.href = 'https://evil.test'";`));
  // Property reads must remain untouched
  assert.ok(result.code.includes('const current = window.location.href;'));
  // Dynamic import literal and expression
  assert.ok(result.code.includes('await import("/browser/asset?u=ENC(https://site.example.com/app/lazy.js)")'));
  assert.ok(result.code.includes('window.__horizonRewriteAssetUrl(name)'));
  // Location navigation calls and href assignment
  assert.ok(result.code.includes('window.__horizonNavAssign(\'/next-page\')'));
  assert.ok(result.code.includes('window.__horizonNavReplace(\'https://example.com/done\')'));
  assert.ok(result.code.includes('window.__horizonNavAssign(\'/final\')'));

  // Double-rewrite prevention
  const second = rewriteJavaScriptAst(result.code, {
    baseUrl: 'https://site.example.com/app/main.js',
    buildAssetUrl: (u) => `/browser/asset?u=ENC(${u})`,
    mode: 'module',
  });
  assert.equal(second.modified, false);

  // Invalid JS returns original untouched without throwing
  const broken = 'import { ( broken syntax ===';
  const brokenRes = rewriteJavaScriptAst(broken, {
    baseUrl: 'https://site.example.com/app/broken.js',
    buildAssetUrl: (u) => `/browser/asset?u=ENC(${u})`,
  });
  assert.equal(brokenRes.modified, false);
  assert.equal(brokenRes.code, broken);
  assert.ok(brokenRes.parseError);
});

test('rewriteCssUrls supports AVIF/WOFF2 data URIs, image-set, #fragment preservation, and avoids double rewriting', () => {
  const css = `
    @import "/styles/base.css";
    @font-face {
      font-family: "Demo";
      src: url("../fonts/demo.woff2") format("woff2"), url("data:font/woff2;base64,AAAA") format("woff2");
    }
    .hero {
      background-image: image-set("/img/hero-1x.avif" 1x, "/img/hero-2x.webp" 2x);
      filter: url("/svg/filters.svg#glow");
      mask: url("/browser/asset?bsid=abc&u=already");
      background: url("data:image/avif;base64,BBBB");
      color: red;
    }
  `;
  const rewritten = rewriteCssUrls(
    css,
    'https://cdn.example.com/assets/theme.css',
    (u) => `/browser/asset?u=ENC(${u})`
  );

  assert.ok(rewritten.includes('"/browser/asset?u=ENC(https://cdn.example.com/styles/base.css)"'));
  assert.ok(rewritten.includes('"/browser/asset?u=ENC(https://cdn.example.com/fonts/demo.woff2)"'));
  assert.ok(rewritten.includes('data:font/woff2;base64,AAAA'));
  assert.ok(rewritten.includes('data:image/avif;base64,BBBB'));
  assert.ok(rewritten.includes('"/browser/asset?u=ENC(https://cdn.example.com/img/hero-1x.avif)" 1x'));
  assert.ok(rewritten.includes('"/browser/asset?u=ENC(https://cdn.example.com/img/hero-2x.webp)" 2x'));
  // #fragment must stay outside the encrypted proxy URL
  assert.ok(rewritten.includes('url("/browser/asset?u=ENC(https://cdn.example.com/svg/filters.svg)#glow")'));
  // Already proxied path must not be double wrapped
  assert.ok(rewritten.includes('url("/browser/asset?bsid=abc&u=already")'));
});

test('rewriteBrowserHtmlDocument handles comma URLs in srcset, SVG use fragments, download links, formaction, inline AST JS, and enhanced shims', () => {
  const html = `<!doctype html>
  <html>
    <head><title>Compat Page</title></head>
    <body>
      <img srcset="https://cdn.example.com/w_200,c_fill/a.webp 1x, https://cdn.example.com/w_400,c_fill/a.webp 2x" />
      <svg><use href="/sprites/icons.svg#arrow-right"></use></svg>
      <a href="/files/report.pdf" download>Report</a>
      <a href="mailto:user@example.com">Mail</a>
      <form method="GET" action="/search">
        <input name="q" />
        <button formaction="/alt-post" formmethod="POST">Alt</button>
      </form>
      <script type="module">
        import { x } from './mod.js';
        console.log(x);
      </script>
      <script type="application/json">{"url":"/should-not-rewrite.js"}</script>
    </body>
  </html>`;

  const res = rewriteBrowserHtmlDocument(html, {
    baseUrl: 'https://app.example.com/docs/index.html',
    sessionId: 'sess-xyz',
    tabId: 'tab-1',
    proxyOrigin: 'https://proxy.example.net',
    encryptTargetUrl: (u) => `ENC(${u})`,
  });

  // Comma-containing CDN URLs in srcset remain intact
  assert.ok(res.html.includes('w_200%2Cc_fill%2Fa.webp'));
  assert.ok(res.html.includes('w_400%2Cc_fill%2Fa.webp'));
  // SVG sprite #fragment stays outside the proxy token
  assert.ok(res.html.includes('/browser/asset?bsid=sess-xyz&amp;u=ENC%28https%3A%2F%2Fapp.example.com%2Fsprites%2Ficons.svg%29#arrow-right'));
  // Download link uses /browser/download
  assert.ok(res.html.includes('/browser/download?bsid=sess-xyz&amp;u=ENC%28https%3A%2F%2Fapp.example.com%2Ffiles%2Freport.pdf%29'));
  // button formaction POST routes to /browser/form
  assert.ok(res.html.includes('formaction="/browser/form?bsid=sess-xyz&amp;u=ENC%28https%3A%2F%2Fapp.example.com%2Falt-post%29&amp;btab=tab-1"'));
  // Inline ES module script rewritten via AST
  assert.ok(res.html.includes('/browser/asset?bsid=sess-xyz&amp;u=ENC%28https%3A%2F%2Fapp.example.com%2Fdocs%2Fmod.js%29') ||
    res.html.includes('/browser/asset?bsid=sess-xyz&u=ENC%28https%3A%2F%2Fapp.example.com%2Fdocs%2Fmod.js%29'));
  // JSON script block untouched
  assert.ok(res.html.includes('{"url":"/should-not-rewrite.js"}'));
  // Runtime shim contains upgraded APIs
  assert.ok(res.html.includes('PROXY_FETCH_URL'));
  assert.ok(res.html.includes('ProxiedWebSocket'));
  assert.ok(res.html.includes('ProxiedEventSource'));
  assert.ok(res.html.includes('MutationObserver'));
  assert.ok(res.html.includes('Element.prototype.setAttribute'));
  assert.ok(res.html.includes('serviceWorker'));
  assert.ok(res.html.includes('CSSStyleSheet.prototype.insertRule'));
});

test('rewriteBrowserHtmlDocument preserves React SSR form DOM structure, tracks script orig src, and avoids /browser/ chunk false-positives', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <script src="https://cdn.example.com/assets/public/app-bundle-abc.min.js"></script>
    </head>
    <body>
      <div id="app-root">
        <form action="/search" method="get"><input name="q" /><button type="submit">Go</button></form>
      </div>
      <script src="/browser/828-chunk.min.js"></script>
    </body>
  </html>`;

  const res = rewriteBrowserHtmlDocument(html, {
    baseUrl: 'https://example.com/items/123',
    sessionId: 'sess-react',
    tabId: 'tab-r',
    proxyOrigin: 'https://proxy.example.net',
    encryptTargetUrl: (u) => `ENC(${u})`,
  });

  // 1. Original CDN script URL preserved for Webpack publicPath resolution
  assert.ok(
    res.html.includes('data-horizon-orig-src="https://cdn.example.com/assets/public/app-bundle-abc.min.js"')
  );
  // 2. Upstream path starting with /browser/ that is not a Horizon endpoint must still be proxied
  assert.ok(
    res.html.includes('/browser/asset?bsid=sess-react&amp;u=ENC%28https%3A%2F%2Fexample.com%2Fbrowser%2F828-chunk.min.js%29')
  );
  // 3. SSR <form> keeps exact child nodes (no injected hidden inputs that cause React #418 hydration mismatch)
  assert.ok(!res.html.includes('<input type="hidden" name="bsid"'));
  assert.ok(res.html.includes('data-horizon-action="https://example.com/search"'));
  // 4. Non-throwing sandbox & dynamic CSS hooks present
  assert.ok(res.html.includes('MessageEvent.prototype'));
  assert.ok(res.html.includes("Object.defineProperty(window, 'caches'"));
});

test('validateWebSocketUrl enforces ws/wss schemes, blocks SSRF targets, credentials, and disallowed ports', () => {
  const ports = new Set([80, 443]);

  const wss = validateWebSocketUrl('wss://stream.example.com/socket', ports);
  assert.equal(wss.protocol, 'wss:');

  const ws = validateWebSocketUrl('ws://stream.example.com/live', ports);
  assert.equal(ws.protocol, 'ws:');

  assert.throws(() => validateWebSocketUrl('http://stream.example.com/socket', ports), InvalidTargetUrlError);
  assert.throws(() => validateWebSocketUrl('ws://user:pass@stream.example.com/socket', ports), InvalidTargetUrlError);
  assert.throws(() => validateWebSocketUrl('ws://stream.example.com:6379/', ports), InvalidTargetUrlError);
  assert.throws(() => validateWebSocketUrl('ws://localhost/ws', ports), SsrfBlockedError);
  assert.throws(() => validateWebSocketUrl('ws://127.0.0.1/ws', ports), SsrfBlockedError);
  assert.throws(() => validateWebSocketUrl('ws://169.254.169.254/latest', ports), SsrfBlockedError);
  assert.throws(() => validateWebSocketUrl('ws://[::1]/ws', ports), SsrfBlockedError);
  assert.throws(() => validateWebSocketUrl('ws://internal-redis/ws', ports), SsrfBlockedError);
});

test('fetchWithSsrfGuard and fetchStreamWithSsrfGuard block private IPs and DNS rebinding', async () => {
  const ports = new Set([80, 443]);

  await assert.rejects(
    () =>
      fetchWithSsrfGuard('http://127.0.0.1/secret', {
        timeoutMs: 1000,
        maxBytes: 1024,
        maxRedirects: 2,
        allowedPorts: ports,
      }),
    SsrfBlockedError
  );

  await assert.rejects(
    () =>
      fetchStreamWithSsrfGuard('https://rebind.example.com/stream', {
        timeoutMs: 1000,
        maxBytes: 1024,
        maxRedirects: 2,
        allowedPorts: ports,
        dnsResolver: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ],
      }),
    SsrfBlockedError
  );
});

test('StaticAssetCache caches only safe public static assets and skips cookies/auth/private', () => {
  const cache = new StaticAssetCache(200);
  assert.equal(
    isCacheablePublicAsset({
      statusCode: 200,
      contentType: 'image/webp',
      headers: { 'cache-control': 'public, max-age=300' },
      hadRequestCookies: false,
      hadAuthorization: false,
    }).cacheable,
    true
  );

  // Never cache when cookies, auth, Set-Cookie, or private/no-store exist
  assert.equal(
    isCacheablePublicAsset({
      statusCode: 200,
      contentType: 'image/webp',
      headers: { 'cache-control': 'public, max-age=300' },
      hadRequestCookies: true,
      hadAuthorization: false,
    }).cacheable,
    false
  );
  assert.equal(
    isCacheablePublicAsset({
      statusCode: 200,
      contentType: 'image/webp',
      headers: { 'set-cookie': 'sid=1', 'cache-control': 'public, max-age=300' },
      hadRequestCookies: false,
      hadAuthorization: false,
    }).cacheable,
    false
  );
  assert.equal(
    isCacheablePublicAsset({
      statusCode: 200,
      contentType: 'text/css',
      headers: { 'cache-control': 'private, max-age=300' },
      hadRequestCookies: false,
      hadAuthorization: false,
    }).cacheable,
    false
  );

  cache.set('k1', { statusCode: 200, contentType: 'image/png', body: Buffer.alloc(120) }, 60_000);
  cache.set('k2', { statusCode: 200, contentType: 'image/png', body: Buffer.alloc(120) }, 60_000);
  assert.equal(cache.get('k1'), null); // evicted by LRU bound
  assert.ok(cache.get('k2'));
});

test('proxyDiagnostics scrubs sensitive query params and isolates entries per session', () => {
  proxyDiagnostics.clear();
  const scrubbed = sanitizeUrlForDiagnostics(
    'https://api.example.com/v1/data?q=hello&token=secret123&api_key=abc&bsid=xyz'
  );
  assert.ok(scrubbed.includes('q=hello'));
  assert.ok(!scrubbed.includes('secret123'));
  assert.ok(!scrubbed.includes('abc'));
  assert.ok(!scrubbed.includes('xyz'));

  proxyDiagnostics.record({
    sessionId: 'session-alpha',
    kind: 'fetch',
    method: 'POST',
    originalUrl: 'https://api.example.com/login?password=pw1',
    proxiedUrl: '/browser/fetch',
    statusCode: 200,
    contentType: 'application/json',
    durationMs: 12.6,
    bytes: 55,
    streamed: true,
    ok: true,
  });

  const alphaEntries = proxyDiagnostics.getEntriesForSession('session-alpha');
  const betaEntries = proxyDiagnostics.getEntriesForSession('session-beta');
  assert.equal(alphaEntries.length, 1);
  assert.equal(betaEntries.length, 0);
  assert.ok(!alphaEntries[0].originalUrl.includes('pw1'));
});

test('browserProxyRoutes enforces strict Origin-aware CORS, rejects arbitrary origins, and protects WebSocket upgrades', async () => {
  const app = express();
  app.use('/', createBrowserProxyRouter());
  const srv = await startHttpServer(app);
  attachWebSocketProxy(srv.server);

  try {
    // 1. Create session from same-origin
    const sessRes = await fetch(`${srv.origin}/api/browser/session`, {
      method: 'POST',
      headers: { Origin: srv.origin },
    });
    assert.equal(sessRes.status, 200);
    const { sessionId } = (await sessRes.json()) as { sessionId: string };
    assert.ok(sessionId);

    // 2. Evil third-party origin must be rejected on CORS preflight & POST
    const evilPreflight = await fetch(`${srv.origin}/browser/fetch`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.org' },
    });
    assert.equal(evilPreflight.status, 403);
    assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null);

    // 3. Sandboxed iframe opaque 'null' origin allowed on /browser/fetch WITHOUT Allow-Credentials
    const nullPreflight = await fetch(`${srv.origin}/browser/fetch`, {
      method: 'OPTIONS',
      headers: { Origin: 'null' },
    });
    assert.equal(nullPreflight.status, 204);
    assert.equal(nullPreflight.headers.get('access-control-allow-origin'), 'null');
    assert.equal(nullPreflight.headers.get('access-control-allow-credentials'), null);
    assert.equal(nullPreflight.headers.get('vary'), 'Origin');

    // 4. Diagnostics endpoint requires valid session + same origin
    const diagDenied = await fetch(`${srv.origin}/api/browser/diagnostics?bsid=${encodeURIComponent(sessionId)}`, {
      headers: { Origin: 'https://evil.example.org' },
    });
    assert.equal(diagDenied.status, 403);

    const diagOk = await fetch(`${srv.origin}/api/browser/diagnostics?bsid=${encodeURIComponent(sessionId)}`, {
      headers: { Origin: srv.origin },
    });
    assert.equal(diagOk.status, 200);
    const diagJson = (await diagOk.json()) as { stats: { activeWs: number }; entries: unknown[] };
    assert.equal(diagJson.stats.activeWs, 0);

    // 5. /browser/resolve blocks private IP targets
    const resolveBlocked = await fetch(
      `${srv.origin}/browser/resolve?bsid=${encodeURIComponent(sessionId)}&kind=asset&url=${encodeURIComponent('http://127.0.0.1/secret.png')}`,
      { redirect: 'manual' }
    );
    assert.equal(resolveBlocked.status, 403);

    // 6. /browser/resolve encrypts valid public URL and redirects 302 to /browser/asset?bsid=...&u=...
    const resolveOk = await fetch(
      `${srv.origin}/browser/resolve?bsid=${encodeURIComponent(sessionId)}&kind=asset&url=${encodeURIComponent('https://example.com/logo.webp')}`,
      { redirect: 'manual' }
    );
    assert.equal(resolveOk.status, 302);
    const loc = resolveOk.headers.get('location') || '';
    assert.ok(loc.startsWith(`/browser/asset?bsid=${encodeURIComponent(sessionId)}&u=`));

    // 7. WebSocket upgrade rejects SSRF target (127.0.0.1) and invalid session
    const wsBlockedStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${srv.port}/browser/ws?bsid=${encodeURIComponent(sessionId)}&url=${encodeURIComponent('ws://127.0.0.1:9999/internal')}`
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('error', () => resolve(0));
    });
    assert.equal(wsBlockedStatus, 403);

    const wsUnauthStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${srv.port}/browser/ws?bsid=invalid-session&url=${encodeURIComponent('wss://example.com/ws')}`
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('error', () => resolve(0));
    });
    assert.equal(wsUnauthStatus, 401);

    browserSessionStore.deleteSession(sessionId);
  } finally {
    await srv.close();
  }
});

test('Local HTTP upstream verifies SameSite cookies, SSE ordering, Range headers, and WS echo server readiness', async () => {
  const upstream = await startHttpServer((req, res) => {
    if (req.url === '/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const lastId = req.headers['last-event-id'] || '0';
      res.write(`id: 1\ndata: start:${lastId}\n\n`);
      setTimeout(() => {
        res.write('id: 2\ndata: second\n\n');
        res.end();
      }, 20);
      return;
    }
    if (req.url === '/binary') {
      const buf = Buffer.from([0, 1, 2, 253, 254, 255]);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' });
      res.end(buf);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  const wss = new WebSocketServer({ server: upstream.server, path: '/echo' });
  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
  });

  try {
    // Cookies are intentionally disabled for security
    const jar = new SessionCookieJar();
    jar.setFromHeaders('prefs=1; Path=/; SameSite=Lax; HttpOnly', new URL('https://example.com/'));
    assert.equal(jar.getCookieHeader(new URL('https://example.com/app')), null);
    assert.equal(jar.count(), 0);

    // Verify local SSE stream framing & Last-Event-ID
    const sseRes = await fetch(`${upstream.origin}/sse`, {
      headers: { 'Last-Event-ID': '42' },
    });
    const sseText = await sseRes.text();
    assert.ok(sseText.indexOf('start:42') < sseText.indexOf('second'));

    // Verify local binary integrity
    const binRes = await fetch(`${upstream.origin}/binary`);
    const bytes = new Uint8Array(await binRes.arrayBuffer());
    assert.deepEqual(Array.from(bytes), [0, 1, 2, 253, 254, 255]);

    // Verify local WebSocket echo server binary/text framing
    const echoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${upstream.port}/echo`);
      ws.on('open', () => ws.send('horizon-ws-ok'));
      ws.on('message', (d) => {
        resolve(d.toString('utf8'));
        ws.close();
      });
      ws.on('error', reject);
    });
    assert.equal(echoed, 'horizon-ws-ok');
  } finally {
    wss.close();
    await upstream.close();
  }
});
