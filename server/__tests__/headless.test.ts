import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  sanitizeDiagnosticText,
  validateChromiumRequestUrl,
  validateHeadlessNavigationUrl,
} from '../headless/headlessGuard.ts';
import { HeadlessError, headlessManager } from '../headless/headlessManager.ts';
import { createHeadlessRouter } from '../routes/headlessRoutes.ts';
import express from 'express';

describe('headlessGuard URL & diagnostic safety', () => {
  it('blocks unsafe schemes and loopback/private targets on top-level navigation', async () => {
    const blocked = [
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://127.0.0.1:8080/',
      'http://localhost:3000/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://192.168.1.1/',
    ];

    for (const url of blocked) {
      await assert.rejects(
        () => validateHeadlessNavigationUrl(url),
        (err: unknown) => err instanceof Error,
        `Expected ${url} to be blocked`
      );
    }
  });

  it('blocks private IP and unsafe scheme subresources in Chromium route guard', async () => {
    const resLoopback = await validateChromiumRequestUrl('http://127.0.0.1/secret', 'fetch');
    assert.equal(resLoopback.allowed, false);

    const resMetadata = await validateChromiumRequestUrl('http://169.254.169.254/latest', 'xhr');
    assert.equal(resMetadata.allowed, false);

    const resFile = await validateChromiumRequestUrl('file:///etc/hosts', 'document');
    assert.equal(resFile.allowed, false);

    const resDataDoc = await validateChromiumRequestUrl('data:text/html,hi', 'document');
    assert.equal(resDataDoc.allowed, false);

    // Inline data images and about:blank are allowed
    const resDataImg = await validateChromiumRequestUrl('data:image/png;base64,iVBOR', 'image');
    assert.equal(resDataImg.allowed, true);

    const resBlank = await validateChromiumRequestUrl('about:blank', 'document');
    assert.equal(resBlank.allowed, true);
  });

  it('redacts query strings and sensitive parameters from diagnostic text', () => {
    const raw = 'Failed fetching https://example.com/api/data?token=abc123&secret=xyz hsid=supersecret';
    const clean = sanitizeDiagnosticText(raw);
    assert.equal(clean.includes('abc123'), false);
    assert.equal(clean.includes('supersecret'), false);
    assert.equal(clean.includes('example.com/api/data'), true);
  });
});

describe('headlessRoutes & /api/health', () => {
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.use('/', createHeadlessRouter());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns healthy non-sensitive status from GET /api/health', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(typeof body.uptimeSec, 'number');
    assert.equal(typeof body.memoryRssMb, 'number');
    assert.equal(typeof body.headless, 'object');
  });

  it('rejects opaque null Origin and cross-origin requests on /api/headless/*', async () => {
    const resNull = await fetch(`${baseUrl}/api/headless/status`, {
      headers: { Origin: 'null' },
    });
    assert.equal(resNull.status, 403);

    const resCross = await fetch(`${baseUrl}/api/headless/status`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(resCross.status, 403);

    const resSame = await fetch(`${baseUrl}/api/headless/status`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(resSame.status, 200);
  });
  it('lists chromium and obscura engines and rejects unsupported engine IDs cleanly', async () => {
    const statusRes = await fetch(`${baseUrl}/api/headless/status`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(statusRes.status, 200);
    const body = (await statusRes.json()) as {
      status: { engines: Array<{ id: string; available: boolean; streamingMode: string }> };
    };
    const ids = body.status.engines.map((e) => e.id);
    assert.deepEqual(ids, ['chromium', 'obscura']);

    for (const unsupported of ['firefox', 'webkit', 'edge-invalid']) {
      const badEngineRes = await fetch(`${baseUrl}/api/headless/session`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine: unsupported }),
      });
      assert.equal(badEngineRes.status, 400);
    }
  });
});

describe('headlessManager real Chromium integration', () => {
  const status = headlessManager.getStatus();

  it('creates isolated sessions, executes JS, handles DOM interaction, isolates cookies, and cleans up', async (t) => {
    if (!status.available) {
      t.skip(status.unavailableReason || 'Chromium binary not installed');
      return;
    }

    const s1 = await headlessManager.createSession({ engine: 'chromium' });
    const s2 = await headlessManager.createSession({ engine: 'chromium' });

    try {
      assert.equal(s1.engine, 'chromium');
      assert.equal(headlessManager.getStatus().activeEngine, 'chromium');

      const t1 = await headlessManager.createTab(s1.sessionId);
      const t2 = await headlessManager.createTab(s2.sessionId);

      // Guard must block direct navigation to localhost
      await assert.rejects(
        () => headlessManager.navigateTab(s1.sessionId, t1.tabId, 'http://127.0.0.1:80/'),
        (err: unknown) => err instanceof HeadlessError && err.code === 'URL_BLOCKED'
      );

      // Non-supported engines must be rejected cleanly with INVALID_ENGINE without disturbing Chromium
      await assert.rejects(
        () => headlessManager.createSession({ engine: 'firefox' as never }),
        (err: unknown) => err instanceof HeadlessError && err.code === 'INVALID_ENGINE'
      );
      assert.equal(headlessManager.getStatus().activeEngine, 'chromium');

      // Launching obscura without replaceActive while chromium is active must throw ENGINE_CONFLICT
      const obsInfo = headlessManager.getStatus().engines.find((e) => e.id === 'obscura');
      if (obsInfo?.available) {
        await assert.rejects(
          () => headlessManager.createSession({ engine: 'obscura', replaceActive: false }),
          (err: unknown) => err instanceof HeadlessError && err.code === 'ENGINE_CONFLICT'
        );
      }

      // Access internal pages solely inside test harness to verify real JS, click, typing, scroll, and cookie isolation
      const handle1 = headlessManager.getTab(s1.sessionId, t1.tabId);
      const handle2 = headlessManager.getTab(s2.sessionId, t2.tabId);

      await handle1.tab.page.setContent(`<!doctype html><html><head><title>JS Test</title></head><body style="height:2000px">
        <input id="box" type="text" />
        <button id="btn" onclick="document.getElementById('out').textContent = 'OK:' + document.getElementById('box').value">Run</button>
        <div id="out">INIT</div>
      </body></html>`);

      // Type via real Playwright input command
      await handle1.tab.page.click('#box');
      await headlessManager.handleCommand(s1.sessionId, t1.tabId, {
        type: 'insertText',
        text: 'こんにちは',
      });
      const btnBox = await handle1.tab.page.locator('#btn').boundingBox();
      assert.ok(btnBox, 'Button bounding box must exist');
      await headlessManager.handleCommand(s1.sessionId, t1.tabId, {
        type: 'click',
        x: btnBox.x + btnBox.width / 2,
        y: btnBox.y + btnBox.height / 2,
      });

      const outText = await handle1.tab.page.textContent('#out');
      assert.equal(outText, 'OK:こんにちは');

      // Scroll via wheel command
      await headlessManager.handleCommand(s1.sessionId, t1.tabId, {
        type: 'wheel',
        deltaX: 0,
        deltaY: 400,
        x: 200,
        y: 200,
      });
      await new Promise((r) => setTimeout(r, 150));
      const scrollY = await handle1.tab.page.evaluate(() => window.scrollY);
      assert.ok(scrollY > 0, `Expected page to scroll, got scrollY=${scrollY}`);

      // Verify JPEG screenshot output
      const shot = await headlessManager.captureScreenshot(s1.sessionId, t1.tabId);
      assert.ok(shot.byteLength > 500, 'Expected non-empty JPEG screenshot');
      assert.equal(shot[0], 0xff);
      assert.equal(shot[1], 0xd8);

      // Verify cookie isolation across separate BrowserContexts
      await handle1.session.context.addCookies([
        {
          name: 'iso_test',
          value: 'session1_only',
          domain: 'example.com',
          path: '/',
        },
      ]);
      const c1 = await handle1.session.context.cookies();
      const c2 = await handle2.session.context.cookies();
      assert.equal(c1.some((c) => c.value === 'session1_only'), true);
      assert.equal(c2.some((c) => c.value === 'session1_only'), false);

      // Clearing cookies in s1 resets s1 count to 0
      const cleared = await headlessManager.clearSessionCookies(s1.sessionId);
      assert.equal(cleared, 0);
      assert.equal((await handle1.session.context.cookies()).length, 0);

      // Toggle heavy media setting per session (must not affect other sessions)
      const s1Initial = handle1.session.blockHeavyMedia;
      const s2Initial = handle2.session.blockHeavyMedia;
      const nextBlock = headlessManager.setSessionBlockHeavyMedia(s1.sessionId, !s1Initial);
      assert.equal(nextBlock, !s1Initial);
      assert.equal(handle2.session.blockHeavyMedia, s2Initial);
    } finally {
      await headlessManager.destroySession(s1.sessionId);
      await headlessManager.destroySession(s2.sessionId);
    }

    const afterStatus = headlessManager.getStatus();
    assert.equal(afterStatus.activeSessions, 0);
    assert.equal(afterStatus.browserRunning, false);
    assert.equal(afterStatus.activeEngine, null);
  });

  it('launches Obscura engine, enforces 1-active-engine lock, executes JS/DOM/screenshot, and cleans up', async (t) => {
    const obsInfo = headlessManager.getStatus().engines.find((e) => e.id === 'obscura');
    if (!obsInfo?.available) {
      t.skip(obsInfo?.unavailableReason || 'Obscura binary not installed');
      return;
    }

    const obsSession = await headlessManager.createSession({ engine: 'obscura', replaceActive: true });
    try {
      assert.equal(obsSession.engine, 'obscura');
      assert.equal(headlessManager.getStatus().activeEngine, 'obscura');

      // Launching chromium without replaceActive must fail cleanly with ENGINE_CONFLICT
      await assert.rejects(
        () => headlessManager.createSession({ engine: 'chromium', replaceActive: false }),
        (err: unknown) => err instanceof HeadlessError && err.code === 'ENGINE_CONFLICT'
      );

      const tab = await headlessManager.createTab(obsSession.sessionId);
      await assert.rejects(
        () => headlessManager.navigateTab(obsSession.sessionId, tab.tabId, 'http://127.0.0.1:80/'),
        (err: unknown) => err instanceof HeadlessError && err.code === 'URL_BLOCKED'
      );

      const handle = headlessManager.getTab(obsSession.sessionId, tab.tabId);
      await handle.tab.page.setContent(`<!doctype html><html><head><title>Obscura Test</title></head><body>
        <button id="btn" onclick="document.getElementById('out').textContent='OBS_OK'">Run</button>
        <div id="out">INIT</div>
      </body></html>`);

      const btnBox = await handle.tab.page.locator('#btn').boundingBox();
      assert.ok(btnBox, 'Obscura button bounding box must exist');
      await headlessManager.handleCommand(obsSession.sessionId, tab.tabId, {
        type: 'click',
        x: btnBox.x + btnBox.width / 2,
        y: btnBox.y + btnBox.height / 2,
      });
      assert.equal(await handle.tab.page.textContent('#out'), 'OBS_OK');

      const shot = await headlessManager.captureScreenshot(obsSession.sessionId, tab.tabId);
      assert.ok(shot.byteLength > 500, 'Expected non-empty JPEG screenshot from Obscura');
      assert.equal(shot[0], 0xff);
      assert.equal(shot[1], 0xd8);
    } finally {
      await headlessManager.destroySession(obsSession.sessionId);
    }

    const afterStatus = headlessManager.getStatus();
    assert.equal(afterStatus.activeSessions, 0);
    assert.equal(afterStatus.browserRunning, false);
    assert.equal(afterStatus.activeEngine, null);
  });
});
