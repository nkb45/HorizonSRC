import assert from 'node:assert/strict';
import test from 'node:test';
import { BookmarksRepository } from '../db/bookmarksRepo.ts';
import { createDatabase } from '../db/database.ts';
import { HistoryRepository } from '../db/historyRepo.ts';
import { TabsRepository } from '../db/tabsRepo.ts';
import { rewriteCssUrls } from '../proxy/cssRewriter.ts';
import { rewriteHtmlDocument } from '../proxy/htmlRewriter.ts';

test('rewriteCssUrls rewrites relative urls and @import while preserving safe data images', () => {
  const css = `
    @import "/styles/base.css";
    body { background: url("../img/bg.png"); }
    .icon { background: url("data:image/png;base64,AAAA"); }
    .bad { background: url("javascript:alert(1)"); }
  `;
  const out = rewriteCssUrls(
    css,
    'https://example.com/assets/app.css',
    (u) => `/proxy/asset?u=${encodeURIComponent(u)}`
  );

  assert.match(out, /@import "\/proxy\/asset\?u=https%3A%2F%2Fexample\.com%2Fstyles%2Fbase\.css"/);
  assert.match(out, /url\("\/proxy\/asset\?u=https%3A%2F%2Fexample\.com%2Fimg%2Fbg\.png"\)/);
  assert.match(out, /data:image\/png;base64,AAAA/);
  assert.doesNotMatch(out, /javascript:alert/);
});

test('rewriteHtmlDocument rewrites links, assets, srcset, GET forms, and neutralizes dangerous schemes', () => {
  const rawHtml = `
    <!doctype html>
    <html>
      <head>
        <title>Test Page</title>
        <base href="https://cdn.example.com/sub/" />
        <link rel="stylesheet" href="theme.css" />
        <meta http-equiv="Content-Security-Policy" content="default-src *" />
      </head>
      <body>
        <a href="/about" target="_top">About</a>
        <a href="javascript:alert(1)">BadLink</a>
        <img src="hero.png" srcset="hero-1x.png 1x, hero-2x.png 2x" />
        <form action="/search" method="GET">
          <input type="text" name="q" />
        </form>
      </body>
    </html>
  `;

  const result = rewriteHtmlDocument(rawHtml, {
    baseUrl: 'https://example.com/index.html',
    sessionId: 'sess-123',
    tabId: 'tab-1',
    encryptTargetUrl: (u) => `ENC(${u})`,
  });

  assert.equal(result.title, 'Test Page');
  assert.doesNotMatch(result.html, /<base\b/i);
  assert.doesNotMatch(result.html, /http-equiv="Content-Security-Policy"/i);
  assert.match(result.html, /href="\/proxy\?sid=sess-123&amp;u=ENC%28https%3A%2F%2Fcdn\.example\.com%2Fabout%29&amp;tab=tab-1"/);
  assert.match(result.html, /target="_self"/);
  assert.doesNotMatch(result.html, /javascript:alert/);
  assert.match(result.html, /\/proxy\/asset\?sid=sess-123&amp;u=ENC%28https%3A%2F%2Fcdn\.example\.com%2Fsub%2Fhero\.png%29/);
  assert.match(result.html, /1x,.*2x/);
  assert.match(result.html, /<input type="hidden" name="sid" value="sess-123"/);
  assert.match(result.html, /HORIZON_PROXY_PAGE_LOADED/);
});

test('SQLite repositories persist bookmarks, history, and tabs cleanly', () => {
  const db = createDatabase(':memory:');
  const bookmarks = new BookmarksRepository(db);
  const history = new HistoryRepository(db);
  const tabs = new TabsRepository(db);

  const bm = bookmarks.upsert('Example', 'https://example.com/');
  assert.equal(bm.title, 'Example');
  assert.equal(bookmarks.listAll().length, 1);

  history.recordVisit('tab-1', 'Example', 'https://example.com/', 200);
  assert.equal(history.listRecent(10).length, 1);

  tabs.replaceAll([
    { id: 'tab-1', title: 'Example', url: 'https://example.com/', isActive: true },
  ]);
  assert.equal(tabs.listAll().length, 1);
  assert.equal(tabs.listAll()[0].isActive, true);

  bookmarks.deleteById(bm.id);
  assert.equal(bookmarks.listAll().length, 0);

  history.clearAll();
  assert.equal(history.listRecent(10).length, 0);
});
