import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { encryptUrl } from '../crypto/aesGcm.ts';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import {
  buildRenderModeStatuses,
  ENGINE_CAPABILITIES,
} from '../headless/engineAdapter.ts';
import {
  sanitizeDiagnosticText,
  validateChromiumRequestUrl,
  validateHeadlessNavigationUrl,
} from '../headless/headlessGuard.ts';
import {
  HeadlessError,
  headlessManager,
  isValidHeadlessEngine,
  resolveChromiumInPlaywrightCache,
} from '../headless/headlessManager.ts';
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
  it('lists chromium, obscura, and lightpanda engines, gates Lightpanda screenshot mode, and rejects unsupported engine IDs cleanly', async () => {
    assert.equal(isValidHeadlessEngine('chromium'), true);
    assert.equal(isValidHeadlessEngine('obscura'), true);
    assert.equal(isValidHeadlessEngine('lightpanda'), true);
    assert.equal(isValidHeadlessEngine('firefox'), false);

    assert.equal(ENGINE_CAPABILITIES.lightpanda.screenshot, false);
    assert.equal(ENGINE_CAPABILITIES.lightpanda.cdpScreencast, false);
    assert.equal(ENGINE_CAPABILITIES.lightpanda.domRendering, true);

    const lpRenderWhenAvailable = buildRenderModeStatuses('lightpanda', true, null);
    assert.equal(lpRenderWhenAvailable.dom.available, true);
    assert.equal(lpRenderWhenAvailable.screenshot.available, false);
    assert.ok(lpRenderWhenAvailable.screenshot.reason);

    // Verify Playwright --only-shell cache layout (as produced in Dockerfile) resolves cleanly without symlinks
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'horizon-pw-cache-'));
    try {
      const olderShell = path.join(tmpCache, 'chromium_headless_shell-1200', 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      const newerShell = path.join(tmpCache, 'chromium_headless_shell-1247', 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      fs.mkdirSync(path.dirname(olderShell), { recursive: true });
      fs.mkdirSync(path.dirname(newerShell), { recursive: true });
      fs.writeFileSync(olderShell, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(newerShell, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      assert.equal(resolveChromiumInPlaywrightCache([tmpCache]), newerShell);
    } finally {
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }

    const statusRes = await fetch(`${baseUrl}/api/headless/status`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(statusRes.status, 200);
    const body = (await statusRes.json()) as {
      status: {
        engines: Array<{
          id: string;
          available: boolean;
          streamingMode: string;
          capabilities: { screenshot: boolean; cdpScreencast: boolean; domRendering: boolean };
          renderModes: {
            dom: { available: boolean };
            screenshot: { available: boolean; reason: string | null };
          };
        }>;
      };
    };
    const ids = body.status.engines.map((e) => e.id);
    assert.deepEqual(ids, ['chromium', 'obscura', 'lightpanda']);

    const lpEngine = body.status.engines.find((e) => e.id === 'lightpanda');
    assert.ok(lpEngine, 'lightpanda must be present in status.engines');
    assert.equal(lpEngine.capabilities.screenshot, false);
    assert.equal(lpEngine.capabilities.cdpScreencast, false);
    assert.equal(lpEngine.capabilities.domRendering, true);
    assert.equal(lpEngine.renderModes.screenshot.available, false);
    assert.equal(lpEngine.renderModes.dom.available, lpEngine.available);

    for (const unsupported of ['firefox', 'webkit', 'edge-invalid']) {
      const badEngineRes = await fetch(`${baseUrl}/api/headless/session`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine: unsupported }),
      });
      assert.equal(badEngineRes.status, 400);
      const errBody = (await badEngineRes.json()) as { code?: string };
      assert.equal(errBody.code, 'INVALID_ENGINE');
    }
  });

  it('requires AES-256-GCM encrypted GET for /api/headless/engine/stop and prevents replay', async () => {
    // Old POST endpoint must be removed
    const postRes = await fetch(`${baseUrl}/api/headless/engine/stop`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postRes.status, 404);

    // Missing params
    const missingRes = await fetch(`${baseUrl}/api/headless/engine/stop`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(missingRes.status, 400);

    // Invalid session
    const badSidRes = await fetch(
      `${baseUrl}/api/headless/engine/stop?sid=unknown-sid&u=invalid`,
      { headers: { Origin: baseUrl } }
    );
    assert.equal(badSidRes.status, 401);

    // Establish real ECDH crypto session
    const init = keyExchangeManager.createServerHandshake();
    const clientEcdh = crypto.createECDH('prime256v1');
    clientEcdh.generateKeys();
    const completed = keyExchangeManager.completeHandshake(
      init.keyId,
      clientEcdh.getPublicKey(undefined, 'uncompressed').toString('base64url')
    );
    const cryptoSession = keyExchangeManager.getSession(completed.sessionId);
    assert.ok(cryptoSession);

    try {
      const buildUrl = (payload: Record<string, unknown>) => {
        const token = encryptUrl(
          cryptoSession.aesKey,
          JSON.stringify(payload),
          completed.sessionId
        );
        return `${baseUrl}/api/headless/engine/stop?sid=${encodeURIComponent(
          completed.sessionId
        )}&u=${encodeURIComponent(token)}`;
      };

      // Tampered ciphertext rejected
      const tamperedRes = await fetch(
        `${baseUrl}/api/headless/engine/stop?sid=${encodeURIComponent(
          completed.sessionId
        )}&u=AAAAAAAAAAAAAAAAAAAA`,
        { headers: { Origin: baseUrl } }
      );
      assert.equal(tamperedRes.status, 400);

      // Expired timestamp rejected
      const expiredRes = await fetch(
        buildUrl({
          action: 'stop_headless',
          engine: 'all',
          ts: Date.now() - 120_000,
          nonce: crypto.randomBytes(16).toString('base64url'),
        }),
        { headers: { Origin: baseUrl } }
      );
      assert.equal(expiredRes.status, 400);
      assert.equal(((await expiredRes.json()) as { code?: string }).code, 'PAYLOAD_EXPIRED');

      // Invalid engine inside encrypted payload rejected
      const badEngineRes = await fetch(
        buildUrl({
          action: 'stop_headless',
          engine: 'firefox',
          ts: Date.now(),
          nonce: crypto.randomBytes(16).toString('base64url'),
        }),
        { headers: { Origin: baseUrl } }
      );
      assert.equal(badEngineRes.status, 400);
      assert.equal(((await badEngineRes.json()) as { code?: string }).code, 'INVALID_ENGINE');

      // Valid encrypted GET succeeds and returns no-referrer header
      const validUrl = buildUrl({
        action: 'stop_headless',
        engine: 'all',
        ts: Date.now(),
        nonce: crypto.randomBytes(16).toString('base64url'),
      });
      const okRes = await fetch(validUrl, { headers: { Origin: baseUrl } });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('referrer-policy'), 'no-referrer');
      const okBody = (await okRes.json()) as { ok?: boolean; status?: { browserRunning?: boolean } };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.status?.browserRunning, false);

      // Replaying the exact same encrypted token is rejected
      const replayRes = await fetch(validUrl, { headers: { Origin: baseUrl } });
      assert.equal(replayRes.status, 409);
      assert.equal(((await replayRes.json()) as { code?: string }).code, 'REPLAY_DETECTED');
    } finally {
      keyExchangeManager.revokeSession(completed.sessionId);
    }
  });

  it('classifies /api/headless/dom/resource timeouts and upstream errors without 500 HEADLESS_ERROR', async () => {
    const { classifyDomResourceError } = await import('../routes/headlessRoutes.ts');
    const { FetchTimeoutError, ResponseTooLargeError } = await import('../security/ssrfFetcher.ts');
    const { SsrfBlockedError } = await import('../security/ipGuard.ts');
    const { InvalidTargetUrlError } = await import('../security/urlValidator.ts');

    const timeout = classifyDomResourceError(
      new FetchTimeoutError('Upstream request timed out after 10000ms')
    );
    assert.equal(timeout.status, 504);
    assert.equal(timeout.code, 'UPSTREAM_TIMEOUT');

    const tooLarge = classifyDomResourceError(new ResponseTooLargeError('Too big'));
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.code, 'PAYLOAD_TOO_LARGE');

    const ssrf = classifyDomResourceError(new SsrfBlockedError('Blocked IP'));
    assert.equal(ssrf.status, 403);
    assert.equal(ssrf.code, 'SSRF_BLOCKED');

    const badUrl = classifyDomResourceError(new InvalidTargetUrlError('Bad URL'));
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.code, 'INVALID_URL');

    const generic = classifyDomResourceError(new Error('ECONNRESET'));
    assert.equal(generic.status, 502);
    assert.equal(generic.code, 'UPSTREAM_ERROR');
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

  it('closes session and engine when last tab closes, and stopActiveEngine cleans up cleanly', async (t) => {
    if (!status.available) {
      t.skip(status.unavailableReason || 'Chromium binary not installed');
      return;
    }

    const s1 = await headlessManager.createSession({ engine: 'chromium' });
    try {
      const t1 = await headlessManager.createTab(s1.sessionId);
      const t2 = await headlessManager.createTab(s1.sessionId);

      const firstClose = await headlessManager.closeTab(s1.sessionId, t1.tabId);
      assert.equal(firstClose, true);
      assert.equal(headlessManager.getStatus().activeSessions, 1);
      assert.equal(headlessManager.getStatus().browserRunning, true);

      const secondClose = await headlessManager.closeTab(s1.sessionId, t2.tabId);
      assert.equal(secondClose, true);
      assert.equal(headlessManager.getStatus().activeSessions, 0);
      assert.equal(headlessManager.getStatus().browserRunning, false);
      assert.equal(headlessManager.getStatus().activeEngine, null);
    } finally {
      await headlessManager.destroySession(s1.sessionId);
    }

    // stopActiveEngine('chromium') must also tear down cleanly
    const s2 = await headlessManager.createSession({ engine: 'chromium' });
    try {
      await headlessManager.createTab(s2.sessionId);
      assert.equal(headlessManager.getStatus().browserRunning, true);

      await headlessManager.stopActiveEngine('chromium');
      const afterStop = headlessManager.getStatus();
      assert.equal(afterStop.activeSessions, 0);
      assert.equal(afterStop.activeTabs, 0);
      assert.equal(afterStop.browserRunning, false);
      assert.equal(afterStop.activeEngine, null);
    } finally {
      await headlessManager.stopActiveEngine('chromium');
    }
  });

  it('launches Obscura engine alongside Chromium concurrently, executes JS/DOM/screenshot, and cleans up independently', async (t) => {
    const obsInfo = headlessManager.getStatus().engines.find((e) => e.id === 'obscura');
    if (!obsInfo?.available) {
      t.skip(obsInfo?.unavailableReason || 'Obscura binary not installed');
      return;
    }

    const obsSession = await headlessManager.createSession({ engine: 'obscura' });
    const chrSession = await headlessManager.createSession({ engine: 'chromium' });
    try {
      assert.equal(obsSession.engine, 'obscura');
      assert.equal(chrSession.engine, 'chromium');

      const bothRunning = headlessManager.getStatus();
      assert.equal(bothRunning.engines.find((e) => e.id === 'obscura')?.running, true);
      assert.equal(bothRunning.engines.find((e) => e.id === 'chromium')?.running, true);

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

      // Stopping Obscura must leave Chromium running
      await headlessManager.stopActiveEngine('obscura');
      const afterObsStop = headlessManager.getStatus();
      assert.equal(afterObsStop.engines.find((e) => e.id === 'obscura')?.running, false);
      assert.equal(afterObsStop.engines.find((e) => e.id === 'chromium')?.running, true);
    } finally {
      await headlessManager.destroySession(obsSession.sessionId);
      await headlessManager.destroySession(chrSession.sessionId);
    }

    const afterStatus = headlessManager.getStatus();
    assert.equal(afterStatus.activeSessions, 0);
    assert.equal(afterStatus.browserRunning, false);
    assert.equal(afterStatus.activeEngine, null);
  });

  it('launches Lightpanda engine in DOM-only mode, blocks screenshot/screencast safely, and cleans up', async (t) => {
    const lpInfo = headlessManager.getStatus().engines.find((e) => e.id === 'lightpanda');
    if (!lpInfo?.available) {
      t.skip(lpInfo?.unavailableReason || 'Lightpanda binary not installed');
      return;
    }

    const lpSession = await headlessManager.createSession({ engine: 'lightpanda', replaceActive: true });
    try {
      assert.equal(lpSession.engine, 'lightpanda');
      const tab = await headlessManager.createTab(lpSession.sessionId);

      await assert.rejects(
        () => headlessManager.navigateTab(lpSession.sessionId, tab.tabId, 'http://127.0.0.1:80/'),
        (err: unknown) => err instanceof HeadlessError && err.code === 'URL_BLOCKED'
      );

      await assert.rejects(
        () => headlessManager.captureScreenshot(lpSession.sessionId, tab.tabId),
        (err: unknown) => err instanceof HeadlessError && err.code === 'UNSUPPORTED_RENDER_MODE'
      );

      let frameCalls = 0;
      const noopConsumer = {
        onFrame: () => {
          frameCalls += 1;
        },
        onState: () => {},
        onDiagnostic: () => {},
        onError: () => {},
      };
      await headlessManager.attachConsumer(lpSession.sessionId, tab.tabId, noopConsumer);
      const tabHandle = headlessManager.getTab(lpSession.sessionId, tab.tabId);
      assert.equal(tabHandle.tab.screencastActive, false);
      assert.equal(frameCalls, 0);
      await headlessManager.detachConsumer(lpSession.sessionId, tab.tabId, noopConsumer);
    } finally {
      await headlessManager.destroySession(lpSession.sessionId);
    }

    const afterStatus = headlessManager.getStatus();
    assert.equal(afterStatus.activeSessions, 0);
    assert.equal(afterStatus.browserRunning, false);
    assert.equal(afterStatus.activeEngine, null);
  });
});
