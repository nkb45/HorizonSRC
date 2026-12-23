import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import { encryptUrl } from '../crypto/aesGcm.ts';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import { rewriteBrowserHtmlDocument } from '../proxy/browserHtmlRewriter.ts';
import { handleBrowserAssetStreamRequest } from '../proxy/browserProxyService.ts';
import { browserSessionStore } from '../proxy/browserSessionStore.ts';
import { rewriteHtmlDocument } from '../proxy/htmlRewriter.ts';
import { clearJsAstCache, rewriteJavaScriptAst } from '../proxy/jsRewriter.ts';
import { handleAssetProxy } from '../proxy/proxyService.ts';
import { staticAssetCache } from '../proxy/staticCache.ts';
import { createBrowserProxyRouter } from '../routes/browserProxyRoutes.ts';
import { createProxyRouter } from '../routes/proxyRoutes.ts';
import { createDatabase } from '../db/database.ts';
import { HistoryRepository } from '../db/historyRepo.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import { clearDnsCache, resolveAndValidateDns } from '../security/ssrfFetcher.ts';
import { sendMaybeCompressed } from '../utils/httpCompression.ts';

function startHttpServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; origin: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        server,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('resolveAndValidateDns bypasses cache for custom resolvers and rejects rebinding IPs', async () => {
  clearDnsCache();
  let calls = 0;
  const customResolver = async () => {
    calls += 1;
    if (calls === 1) {
      return [{ address: '93.184.216.34', family: 4 as const }];
    }
    return [{ address: '127.0.0.1', family: 4 as const }];
  };

  const first = await resolveAndValidateDns('rebind-check.example.com', customResolver);
  assert.equal(first.address, '93.184.216.34');
  assert.equal(calls, 1);

  await assert.rejects(
    () => resolveAndValidateDns('rebind-check.example.com', customResolver),
    SsrfBlockedError
  );
  assert.equal(calls, 2);

  // Direct IP literals still validate immediately
  const ipTarget = await resolveAndValidateDns('93.184.216.34');
  assert.equal(ipTarget.address, '93.184.216.34');
  await assert.rejects(() => resolveAndValidateDns('10.0.0.1'), SsrfBlockedError);
});

test('rewriteJavaScriptAst fast-paths plain code and shares AST edit plans across different sessions', () => {
  clearJsAstCache();

  // Plain utility bundle with no import/export or location navigation skips parsing
  const plainCode = 'const sum = (a, b) => a + b;\nwindow.location.href;\nconsole.log(sum(1, 2));';
  const plainRes = rewriteJavaScriptAst(plainCode, {
    baseUrl: 'https://cdn.example.com/util.js',
    buildAssetUrl: (u) => `/sess1?u=${u}`,
    mode: 'auto',
  });
  assert.equal(plainRes.modified, false);
  assert.equal(plainRes.code, plainCode);

  const moduleCode = `
    import { init } from './boot.js';
    export const go = () => window.location.assign('/home');
    init();
  `;
  const first = rewriteJavaScriptAst(moduleCode, {
    baseUrl: 'https://app.example.com/assets/entry.js',
    buildAssetUrl: (u) => `/browser/asset?bsid=s1&u=${encodeURIComponent(u)}`,
    mode: 'module',
  });
  assert.equal(first.modified, true);
  assert.ok(first.code.includes('bsid=s1'));

  // Same code + baseUrl + mode with a different session builder must use cached edit plan and output s2 URLs
  const second = rewriteJavaScriptAst(moduleCode, {
    baseUrl: 'https://app.example.com/assets/entry.js',
    buildAssetUrl: (u) => `/browser/asset?bsid=s2&u=${encodeURIComponent(u)}`,
    mode: 'module',
  });
  assert.equal(second.modified, true);
  assert.ok(second.code.includes('bsid=s2'));
  assert.ok(!second.code.includes('bsid=s1'));
});

test('single-pass HTML & VBroser rewriters preserve form hidden inputs, formaction, SVG fragments, and runtime &direct=1', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Single Pass Test</title>
      <style>body { background: url("/bg.webp"); }</style>
    </head>
    <body>
      <form method="GET" action="/search?lang=ja">
        <input name="q" value="horizon" />
        <button formaction="/alt" formmethod="POST">Alt</button>
      </form>
      <svg><use xlink:href="/icons.svg#logo"></use></svg>
      <img srcset="/a.png 1x, /b.png 2x" />
      <noscript><img src="/fallback.png" /></noscript>
    </body>
  </html>`;

  const htmlMode = rewriteHtmlDocument(html, {
    baseUrl: 'https://example.org/app/index.html',
    sessionId: 'sid-1',
    tabId: 'tab-1',
    encryptTargetUrl: (u) => `ENC(${u})`,
  });
  assert.ok(htmlMode.html.includes('action="/proxy"'));
  assert.ok(htmlMode.html.includes('name="sid" value="sid-1"'));
  assert.ok(htmlMode.html.includes('name="u" value="ENC(https://example.org/search?lang=ja)"'));
  assert.ok(htmlMode.html.includes('name="tab" value="tab-1"'));
  assert.ok(htmlMode.html.includes('/proxy/asset?sid=sid-1&u=ENC%28https%3A%2F%2Fexample.org%2Fbg.webp%29'));
  assert.ok(htmlMode.html.includes('/proxy/asset?sid=sid-1&amp;u=ENC%28https%3A%2F%2Fexample.org%2Fa.png%29 1x'));

  const browserMode = rewriteBrowserHtmlDocument(html, {
    baseUrl: 'https://example.org/app/index.html',
    sessionId: 'bsid-1',
    tabId: 'btab-1',
    proxyOrigin: 'https://proxy.example.org',
    encryptTargetUrl: (u) => `ENC(${u})`,
  });
  assert.ok(browserMode.html.includes('action="/browser/page"'));
  assert.ok(browserMode.html.includes('data-horizon-action="https://example.org/search?lang=ja"'));
  assert.ok(!browserMode.html.includes('name="bsid" value="bsid-1"'));
  assert.ok(browserMode.html.includes('&direct=1'));
});

test('sendMaybeCompressed gzips compressible payloads >= 1KB and skips small or binary payloads', async () => {
  const app = express();
  app.get('/large-html', async (req, res) => {
    const html = '<div>' + 'horizon-fast-proxy-'.repeat(120) + '</div>';
    await sendMaybeCompressed(req, res, 200, 'text/html; charset=utf-8', html);
  });
  app.get('/small-html', async (req, res) => {
    await sendMaybeCompressed(req, res, 200, 'text/html; charset=utf-8', '<p>ok</p>');
  });
  app.get('/binary', async (req, res) => {
    await sendMaybeCompressed(req, res, 200, 'image/png', Buffer.alloc(2048, 7));
  });

  const srv = await startHttpServer(app);
  try {
    const rawCompressed = await new Promise<{ status: number; encoding: string | undefined; body: Buffer }>((resolve, reject) => {
      http
        .get(`${srv.origin}/large-html`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              encoding: res.headers['content-encoding'],
              body: Buffer.concat(chunks),
            })
          );
        })
        .on('error', reject);
    });
    assert.equal(rawCompressed.status, 200);
    assert.equal(rawCompressed.encoding, 'gzip');
    const inflated = zlib.gunzipSync(rawCompressed.body).toString('utf8');
    assert.ok(inflated.includes('horizon-fast-proxy-'));

    const smallRes = await fetch(`${srv.origin}/small-html`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(smallRes.headers.get('content-encoding'), null);
    assert.equal(await smallRes.text(), '<p>ok</p>');

    const binRes = await fetch(`${srv.origin}/binary`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(binRes.headers.get('content-encoding'), null);
    assert.equal((await binRes.arrayBuffer()).byteLength, 2048);
  } finally {
    await srv.close();
  }
});

test('staticAssetCache serves CSS, binary assets, and 304 Not Modified cleanly for both HTML and VBroser modes', async () => {
  staticAssetCache.clear();
  try {
    const hs = keyExchangeManager.createServerHandshake();
    const clientEcdh = crypto.createECDH('prime256v1');
    clientEcdh.generateKeys();
    const completed = keyExchangeManager.completeHandshake(
      hs.keyId,
      clientEcdh.getPublicKey(undefined, 'uncompressed').toString('base64url')
    );
    const htmlKeyPair = keyExchangeManager.getSession(completed.sessionId)!;
    const browserSess = browserSessionStore.createSession();

    const cssUrl = 'https://cdn.example.com/styles/main.css';
    const pngUrl = 'https://cdn.example.com/img/logo.png';
    const jsUrl = 'https://cdn.example.com/js/app.js';

    staticAssetCache.set(
      `raw-css:${cssUrl}`,
      {
        statusCode: 200,
        contentType: 'text/css; charset=utf-8',
        body: Buffer.from('body { background: url("/img/logo.png"); }', 'utf8'),
        finalUrl: cssUrl,
        etag: '"css-v1"',
      },
      60_000
    );
    staticAssetCache.set(
      `bin:${pngUrl}`,
      {
        statusCode: 200,
        contentType: 'image/png',
        body: Buffer.from([137, 80, 78, 71, 1, 2, 3]),
        etag: '"png-v1"',
      },
      60_000
    );
    staticAssetCache.set(
      `raw-js:${jsUrl}`,
      {
        statusCode: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: Buffer.from("import x from './chunk.js'; console.log(x);", 'utf8'),
        finalUrl: jsUrl,
        etag: '"js-v1"',
      },
      60_000
    );

    // HTML mode asset proxy
    const htmlTokenCss = encryptUrl(htmlKeyPair.aesKey, cssUrl, htmlKeyPair.sessionId);
    const htmlCssRes = await handleAssetProxy(htmlKeyPair.sessionId, htmlTokenCss);
    assert.equal(htmlCssRes.statusCode, 200);
    assert.ok(htmlCssRes.body.toString('utf8').includes('/proxy/asset?sid='));
    assert.equal(htmlCssRes.cacheControl, 'private, max-age=120');

    const htmlTokenPng = encryptUrl(htmlKeyPair.aesKey, pngUrl, htmlKeyPair.sessionId);
    const htmlPng304 = await handleAssetProxy(htmlKeyPair.sessionId, htmlTokenPng, '"png-v1"');
    assert.equal(htmlPng304.statusCode, 304);
    assert.equal(htmlPng304.body.length, 0);

    // VBroser mode asset stream
    const bCssToken = browserSessionStore.encryptUrlForSession(browserSess, cssUrl);
    const bCssRes = await handleBrowserAssetStreamRequest({
      sessionId: browserSess.sessionId,
      encryptedToken: bCssToken,
    });
    assert.equal(bCssRes.kind, 'buffered');
    if (bCssRes.kind === 'buffered') {
      assert.ok(bCssRes.body.toString('utf8').includes(`/browser/asset?bsid=${encodeURIComponent(browserSess.sessionId)}`));
      assert.equal(bCssRes.cacheControl, 'private, max-age=120');
    }

    const bJsToken = browserSessionStore.encryptUrlForSession(browserSess, jsUrl);
    const bJsRes = await handleBrowserAssetStreamRequest({
      sessionId: browserSess.sessionId,
      encryptedToken: bJsToken,
    });
    assert.equal(bJsRes.kind, 'buffered');
    if (bJsRes.kind === 'buffered') {
      assert.ok(bJsRes.body.toString('utf8').includes(`/browser/asset?bsid=${encodeURIComponent(browserSess.sessionId)}`));
      assert.equal(bJsRes.cacheControl, 'private, max-age=120');
    }

    const bPngToken = browserSessionStore.encryptUrlForSession(browserSess, pngUrl);
    const bPng304 = await handleBrowserAssetStreamRequest({
      sessionId: browserSess.sessionId,
      encryptedToken: bPngToken,
      ifNoneMatch: '"png-v1"',
    });
    assert.equal(bPng304.kind, 'buffered');
    if (bPng304.kind === 'buffered') {
      assert.equal(bPng304.statusCode, 304);
      assert.equal(bPng304.body.length, 0);
    }

    // Also verify HTTP route serves cached HTML-mode asset directly with 304 support
    const app = express();
    app.use('/', createProxyRouter(new HistoryRepository(createDatabase())));
    const srv = await startHttpServer(app);
    try {
      const res200 = await fetch(
        `${srv.origin}/proxy/asset?sid=${encodeURIComponent(htmlKeyPair.sessionId)}&u=${encodeURIComponent(htmlTokenPng)}`
      );
      assert.equal(res200.status, 200);
      assert.equal(res200.headers.get('cache-control'), 'private, max-age=120');
      assert.equal(res200.headers.get('etag'), '"png-v1"');

      const res304 = await fetch(
        `${srv.origin}/proxy/asset?sid=${encodeURIComponent(htmlKeyPair.sessionId)}&u=${encodeURIComponent(htmlTokenPng)}`,
        { headers: { 'If-None-Match': '"png-v1"' } }
      );
      assert.equal(res304.status, 304);
    } finally {
      await srv.close();
    }

    browserSessionStore.deleteSession(browserSess.sessionId);
    keyExchangeManager.revokeSession(htmlKeyPair.sessionId);
  } finally {
    staticAssetCache.clear();
  }
});

test('/browser/resolve?direct=1 serves directly with scoped CORS & SSRF checks while preserving legacy 302', async () => {
  staticAssetCache.clear();
  const app = express();
  app.use('/', createBrowserProxyRouter());
  const srv = await startHttpServer(app);

  try {
    const sessRes = await fetch(`${srv.origin}/api/browser/session`, {
      method: 'POST',
      headers: { Origin: srv.origin },
    });
    const { sessionId } = (await sessRes.json()) as { sessionId: string };

    // Legacy resolve without direct=1 returns 302
    const redirectRes = await fetch(
      `${srv.origin}/browser/resolve?bsid=${encodeURIComponent(sessionId)}&kind=asset&url=${encodeURIComponent('https://cdn.example.com/a.png')}`,
      { redirect: 'manual' }
    );
    assert.equal(redirectRes.status, 302);

    // Direct resolve with cached asset returns 200 directly (no 302 hop) + scoped CORS
    const targetUrl = 'https://cdn.example.com/direct-asset.png';
    staticAssetCache.set(
      `bin:${targetUrl}`,
      {
        statusCode: 200,
        contentType: 'image/png',
        body: Buffer.from([1, 2, 3, 4]),
        etag: '"dir-1"',
      },
      60_000
    );

    const directOk = await fetch(
      `${srv.origin}/browser/resolve?bsid=${encodeURIComponent(sessionId)}&kind=asset&direct=1&url=${encodeURIComponent(targetUrl)}`,
      {
        headers: { Origin: 'null' },
        redirect: 'manual',
      }
    );
    assert.equal(directOk.status, 200);
    assert.equal(directOk.headers.get('access-control-allow-origin'), 'null');
    assert.equal(directOk.headers.get('cache-control'), 'private, max-age=120');
    assert.deepEqual(Array.from(new Uint8Array(await directOk.arrayBuffer())), [1, 2, 3, 4]);

    // Evil origin rejected even on direct resolve
    const evilOriginRes = await fetch(
      `${srv.origin}/browser/resolve?bsid=${encodeURIComponent(sessionId)}&kind=asset&direct=1&url=${encodeURIComponent(targetUrl)}`,
      {
        headers: { Origin: 'https://evil.example.org' },
      }
    );
    assert.equal(evilOriginRes.status, 403);

    // SSRF blocked on direct resolve
    const ssrfRes = await fetch(
      `${srv.origin}/browser/resolve?bsid=${encodeURIComponent(sessionId)}&kind=asset&direct=1&url=${encodeURIComponent('http://127.0.0.1/secret.png')}`,
      {
        headers: { Origin: 'null' },
      }
    );
    assert.equal(ssrfRes.status, 403);

    browserSessionStore.deleteSession(sessionId);
  } finally {
    staticAssetCache.clear();
    await srv.close();
  }
});
