import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteBrowserHtmlDocument } from '../proxy/browserHtmlRewriter.ts';
import { BrowserSessionStore } from '../proxy/browserSessionStore.ts';
import { SessionCookieJar } from '../proxy/cookieJar.ts';

test('SessionCookieJar enforces domain, path, secure, expiry, and rejects cross-domain cookies', () => {
  const jar = new SessionCookieJar();
  const now = 1_700_000_000_000;
  const originUrl = new URL('https://app.example.com/account/profile');

  jar.setFromHeaders(
    [
      'sid=abc123; Path=/account; HttpOnly; Secure',
      'theme=dark; Domain=.example.com; Path=/; Max-Age=60',
      'bad=evil; Domain=other.org; Path=/',
      'tld=nope; Domain=com; Path=/',
      'gone=old; Path=/; Max-Age=0',
    ],
    originUrl,
    now
  );

  // Matching HTTPS path gets both (longer path first)
  assert.equal(
    jar.getCookieHeader(new URL('https://app.example.com/account/settings'), now),
    'sid=abc123; theme=dark'
  );

  // HTTP request must NOT receive Secure cookie
  assert.equal(
    jar.getCookieHeader(new URL('http://app.example.com/account/settings'), now),
    'theme=dark'
  );

  // Subdomain gets Domain cookie but NOT hostOnly sid cookie
  assert.equal(
    jar.getCookieHeader(new URL('https://sub.example.com/'), now),
    'theme=dark'
  );

  // Unrelated domain receives nothing
  assert.equal(jar.getCookieHeader(new URL('https://other.org/'), now), null);

  // After Max-Age expires, theme cookie is pruned
  assert.equal(
    jar.getCookieHeader(new URL('https://sub.example.com/'), now + 61_000),
    null
  );
  assert.equal(jar.count(now + 61_000), 1);
});

test('BrowserSessionStore strictly isolates AES-256-GCM tokens and CookieJars between sessions', () => {
  const store = new BrowserSessionStore('test-env-secret-key-for-unit-tests-only', 60_000);
  const sA = store.createSession();
  const sB = store.createSession();

  assert.notEqual(sA.sessionId, sB.sessionId);

  // Token encrypted for session A must decrypt for A and FAIL for B
  const tokenA = store.encryptUrlForSession(sA, 'https://example.com/private');
  assert.equal(
    store.decryptUrlForSession(sA, tokenA),
    'https://example.com/private'
  );
  assert.throws(() => store.decryptUrlForSession(sB, tokenA));

  // Tampered token must fail GCM authentication
  const tampered = tokenA.slice(0, -2) + (tokenA.endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => store.decryptUrlForSession(sA, tampered));

  // Cookies set in session A must NEVER appear in session B
  const target = new URL('https://example.com/');
  sA.cookieJar.setFromHeaders('user=alice; Path=/; HttpOnly', target);
  sB.cookieJar.setFromHeaders('user=bob; Path=/; HttpOnly', target);

  assert.equal(sA.cookieJar.getCookieHeader(target), 'user=alice');
  assert.equal(sB.cookieJar.getCookieHeader(target), 'user=bob');

  // Clearing session A cookies must NOT clear session B
  assert.equal(store.clearCookies(sA.sessionId), true);
  assert.equal(sA.cookieJar.getCookieHeader(target), null);
  assert.equal(sB.cookieJar.getCookieHeader(target), 'user=bob');
});

test('rewriteBrowserHtmlDocument rewrites links, assets, GET/POST forms, and injects fetch/XHR/open shim', () => {
  const result = rewriteBrowserHtmlDocument(
    `<!doctype html>
    <html>
      <head>
        <title>Demo Site</title>
        <link rel="stylesheet" href="/css/main.css" />
        <style>.hero { background-image: url("../img/bg.png"); }</style>
      </head>
      <body>
        <a href="/next">Next</a>
        <a href="javascript:alert(1)">Bad</a>
        <img src="/logo.png" srcset="/logo-2x.png 2x" />
        <form method="POST" action="/login">
          <input name="user" />
        </form>
        <form method="GET" action="/search">
          <input name="q" />
        </form>
      </body>
    </html>`,
    {
      baseUrl: 'https://demo.example.com/dir/index.html',
      sessionId: 'sess-123',
      tabId: 'browser-main',
      proxyOrigin: 'https://proxy.example.net',
      encryptTargetUrl: (url) => `ENC(${url})`,
    }
  );

  assert.equal(result.title, 'Demo Site');
  assert.ok(result.html.includes('/browser/page?bsid=sess-123&amp;u=ENC%28https%3A%2F%2Fdemo.example.com%2Fnext%29'));
  assert.ok(result.html.includes('/browser/asset?bsid=sess-123&amp;u=ENC%28https%3A%2F%2Fdemo.example.com%2Fcss%2Fmain.css%29'));
  assert.ok(result.html.includes('/browser/asset?bsid=sess-123&u=ENC%28https%3A%2F%2Fdemo.example.com%2Fimg%2Fbg.png%29'));
  assert.ok(result.html.includes('/browser/asset?bsid=sess-123&amp;u=ENC%28https%3A%2F%2Fdemo.example.com%2Flogo-2x.png%29 2x'));
  assert.ok(result.html.includes('action="/browser/form?bsid=sess-123&amp;u=ENC%28https%3A%2F%2Fdemo.example.com%2Flogin%29'));
  assert.ok(result.html.includes('action="/browser/page"'));
  assert.ok(result.html.includes('window.fetch = function'));
  assert.ok(result.html.includes('window.XMLHttpRequest = ProxiedXHR'));
  assert.ok(result.html.includes('window.open = function'));
  assert.ok(result.html.includes('https://proxy.example.net'));
  assert.ok(!result.html.includes('javascript:alert(1)'));
});
