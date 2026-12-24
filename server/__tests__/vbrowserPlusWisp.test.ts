import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type net from 'node:net';
import test from 'node:test';
import express from 'express';
import WebSocket from 'ws';
import { loadConfig } from '../config.ts';
import { createVBrowserPlusRouter } from '../routes/vbrowserPlusRoutes.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import { InvalidTargetUrlError } from '../security/urlValidator.ts';
import {
  clearObservedMainOrigins,
  isProxyOriginRequest,
  resolveScramjetProxyOrigin,
} from '../vbrowserPlus/originHelper.ts';
import { createScramjetProxyApp } from '../vbrowserPlus/scramjetProxyApp.ts';
import { WispTokenManager } from '../vbrowserPlus/wispAuth.ts';
import {
  applyWispSecurityOptions,
  attachWispGateway,
  createGuardedWispTcpSocketClass,
  DisabledUDPSocket,
  validateAndResolveWispTarget,
} from '../vbrowserPlus/wispGateway.ts';
import { server as wisp } from '@mercuryworkshop/wisp-js/server';

const PROXY_ORIGIN = 'http://localhost:3001';
const MAIN_ORIGIN = 'http://localhost:3000';

function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function rawUpgradeStatus(
  port: number,
  path: string,
  headers: Record<string, string>
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ statusCode: 101, body: '' });
    });
    req.on('error', reject);
    req.end();
  });
}

test('WispTokenManager enforces signature, expiry, origin binding, and usage limits', () => {
  const manager = new WispTokenManager({
    secret: 'unit-test-secret',
    ttlMs: 10_000,
    maxUsesPerToken: 2,
  });

  const now = 1_700_000_000_000;
  const { token } = manager.mintToken(PROXY_ORIGIN, now);

  assert.equal(manager.verifyToken(token, PROXY_ORIGIN, { now: now + 100 }).valid, true);
  assert.equal(manager.verifyToken(token, PROXY_ORIGIN, { now: now + 200 }).valid, true);
  // Exceeded maxUsesPerToken = 2
  assert.equal(manager.verifyToken(token, PROXY_ORIGIN, { now: now + 300 }).valid, false);

  const fresh = manager.mintToken(PROXY_ORIGIN, now).token;
  // Wrong / missing / null origins must fail
  assert.equal(manager.verifyToken(fresh, MAIN_ORIGIN, { now, consumeUse: false }).valid, false);
  assert.equal(manager.verifyToken(fresh, 'https://evil.example', { now, consumeUse: false }).valid, false);
  assert.equal(manager.verifyToken(fresh, 'null', { now, consumeUse: false }).valid, false);
  assert.equal(manager.verifyToken(fresh, undefined, { now, consumeUse: false }).valid, false);

  // Expired token must fail
  assert.equal(manager.verifyToken(fresh, PROXY_ORIGIN, { now: now + 10_001, consumeUse: false }).valid, false);

  // Tampered token must fail
  const tampered = `${fresh.slice(0, -4)}AAAA`;
  assert.equal(manager.verifyToken(tampered, PROXY_ORIGIN, { now, consumeUse: false }).valid, false);

  // Token must be AES-256-GCM encrypted (opaque URL-safe blob, no plaintext JSON/origin, random IV)
  const fresh2 = manager.mintToken(PROXY_ORIGIN, now).token;
  assert.notEqual(fresh, fresh2);
  assert.match(fresh, /^[A-Za-z0-9_-]+$/);
  const rawDecoded = Buffer.from(fresh, 'base64url').toString('utf8');
  assert.equal(rawDecoded.includes(PROXY_ORIGIN), false);
  assert.equal(rawDecoded.includes('"jti"'), false);
  assert.equal(rawDecoded.includes('"origin"'), false);

  // Frame token must also be encrypted and strictly separated from Wisp tokens
  const { frameToken } = manager.mintFrameToken(MAIN_ORIGIN, now);
  assert.match(frameToken, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(frameToken, 'base64url').toString('utf8').includes(MAIN_ORIGIN), false);
  assert.equal(manager.verifyFrameToken(frameToken, { now: now + 100 }).payload?.origin, MAIN_ORIGIN);
  assert.equal(manager.verifyFrameToken(fresh, { now }).valid, false);
  assert.equal(manager.verifyToken(frameToken, MAIN_ORIGIN, { now, consumeUse: false }).valid, false);
  assert.equal(manager.verifyFrameToken(`${frameToken.slice(0, -4)}AAAA`, { now }).valid, false);
});

test('Wisp gateway rejects unauthorized upgrades, enforces Origin and token, and enforces connection & rate limits', async () => {
  const appConfig = {
    ...loadConfig(),
    port: 3000,
    scramjetProxyOrigin: PROXY_ORIGIN,
    wispMaxConnections: 2,
    wispMaxConnectionsPerIp: 2,
    wispUpgradeRateLimitPerMin: 10,
    wispTokenTtlMs: 30_000,
  };

  const tokenManager = new WispTokenManager({ secret: 'gw-test-secret', ttlMs: 30_000 });
  const { server, port } = await startHttpServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });

  try {
    attachWispGateway(server, { appConfig, tokenManager });
    const validToken = tokenManager.mintToken(PROXY_ORIGIN).token;

    // 1. Missing token -> 401
    const missingToken = await rawUpgradeStatus(port, '/wisp/', { Origin: PROXY_ORIGIN });
    assert.equal(missingToken.statusCode, 401);

    // 2. Missing Origin -> 401
    const missingOrigin = await rawUpgradeStatus(
      port,
      `/wisp/${encodeURIComponent(validToken)}/`,
      {}
    );
    assert.equal(missingOrigin.statusCode, 401);

    // 3. Main origin trying to use Wisp directly (must only allow proxy origin) -> 401
    const mainOriginAttempt = await rawUpgradeStatus(
      port,
      `/wisp/${encodeURIComponent(validToken)}/`,
      { Origin: MAIN_ORIGIN }
    );
    assert.equal(mainOriginAttempt.statusCode, 401);

    // 4. Third-party origin -> 401
    const evilOriginAttempt = await rawUpgradeStatus(
      port,
      `/wisp/${encodeURIComponent(validToken)}/`,
      { Origin: 'https://attacker.example' }
    );
    assert.equal(evilOriginAttempt.statusCode, 401);

    // 5. Invalid/tampered token -> 401
    const badTokenAttempt = await rawUpgradeStatus(port, '/wisp/invalid.token/', {
      Origin: PROXY_ORIGIN,
    });
    assert.equal(badTokenAttempt.statusCode, 401);

    // 6. Valid Origin + Valid Token -> opens Wisp WebSocket and completes Wisp v2 handshake
    const openWs = (tok: string): Promise<WebSocket> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/wisp/${encodeURIComponent(tok)}/`,
          ['wisp-v2'],
          { headers: { Origin: PROXY_ORIGIN } }
        );
        ws.once('open', () => resolve(ws));
        ws.once('unexpected-response', (_req, res) => {
          reject(new Error(`Unexpected HTTP ${res.statusCode}`));
        });
        ws.once('error', reject);
      });

    const ws1 = await openWs(validToken);
    const ws2 = await openWs(validToken);

    // 7. Third concurrent connection exceeds wispMaxConnections (2) -> 429 Too Many Requests
    const overConn = await rawUpgradeStatus(
      port,
      `/wisp/${encodeURIComponent(validToken)}/`,
      { Origin: PROXY_ORIGIN }
    );
    assert.equal(overConn.statusCode, 429);

    ws1.close();
    ws2.close();
    await new Promise((r) => setTimeout(r, 50));

    // 8. Rate limit check after exhausting remaining 7 allowed upgrades in the 10/min window
    let gotRateLimited = false;
    for (let i = 0; i < 12; i++) {
      const tok = tokenManager.mintToken(PROXY_ORIGIN).token;
      const res = await rawUpgradeStatus(port, `/wisp/${encodeURIComponent(tok)}/`, {
        Origin: PROXY_ORIGIN,
      });
      if (res.statusCode === 429) {
        gotRateLimited = true;
        break;
      }
    }
    assert.equal(gotRateLimited, true, 'Expected burst Wisp upgrades to hit 429 rate limit');
  } finally {
    await closeHttpServer(server);
  }
});

test('Wisp SSRF guard disables UDP, blocks private/loopback/metadata/rebinding DNS, and pins validated IP on connect', async () => {
  const allowedPorts = new Set([80, 443]);
  const appConfig = {
    ...loadConfig(),
    allowedPorts,
  };
  applyWispSecurityOptions(appConfig);

  assert.equal(wisp.options.allow_udp_streams, false);
  assert.equal(wisp.options.allow_private_ips, false);
  assert.equal(wisp.options.allow_loopback_ips, false);
  assert.equal(wisp.options.dns_ttl, 0);

  // UDP socket class rejects connect/send with SsrfBlockedError
  const disabledUdp = new DisabledUDPSocket('1.1.1.1', 53);
  await assert.rejects(() => disabledUdp.connect(), SsrfBlockedError);
  await assert.rejects(() => disabledUdp.send(), SsrfBlockedError);

  // Blocked hostnames & IPs
  const ssrfTargets: Array<[string, number]> = [
    ['localhost', 80],
    ['sub.localhost', 443],
    ['127.0.0.1', 80],
    ['::1', 443],
    ['::ffff:127.0.0.1', 80],
    ['10.0.0.5', 443],
    ['172.16.0.1', 443],
    ['192.168.1.10', 80],
    ['100.64.0.1', 443],
    ['169.254.169.254', 80],
    ['metadata.google.internal', 80],
    ['service.internal', 443],
    ['printer.local', 80],
    ['redis', 80],
  ];
  for (const [host, port] of ssrfTargets) {
    await assert.rejects(
      () => validateAndResolveWispTarget(host, port, allowedPorts),
      SsrfBlockedError,
      `Expected ${host}:${port} to be blocked`
    );
  }

  // Disallowed ports
  for (const badPort of [22, 25, 3306, 6379, 8080, 0, 65536]) {
    await assert.rejects(
      () => validateAndResolveWispTarget('93.184.216.34', badPort, allowedPorts),
      InvalidTargetUrlError,
      `Expected port ${badPort} to be rejected`
    );
  }

  // Split-record DNS rebinding rejection
  await assert.rejects(
    () =>
      validateAndResolveWispTarget('rebind.example.com', 443, allowedPorts, async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    SsrfBlockedError
  );

  // Pinned IP connect verification using fake net.Socket to record exact options passed to socket.connect
  const connectCalls: Array<Record<string, unknown>> = [];
  const targetConnectEvents: Array<{ hostname: string; ip: string; port: number; family: 4 | 6 }> = [];

  class FakeNetSocket extends EventEmitter {
    destroyed = false;
    writable = true;
    setNoDelay() {
      return this;
    }
    connect(opts: Record<string, unknown>) {
      connectCalls.push(opts);
      queueMicrotask(() => this.emit('connect'));
      return this;
    }
    write(_data: unknown, cb?: () => void) {
      cb?.();
      return true;
    }
    end() {
      return this;
    }
    destroy() {
      this.destroyed = true;
      return this;
    }
    pause() {
      return this;
    }
    resume() {
      return this;
    }
  }

  const GuardedSocket = createGuardedWispTcpSocketClass({
    allowedPorts,
    dnsResolver: async (hostname) => {
      if (hostname === 'rebind-later.example.com') {
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    },
    socketFactory: () => new FakeNetSocket() as unknown as net.Socket,
    onTargetConnect: (info) => targetConnectEvents.push(info),
  });

  // Malicious ipOverride passed to connect() must still be blocked
  const maliciousOverrideSock = new GuardedSocket('safe.example.com', 443);
  await assert.rejects(() => maliciousOverrideSock.connect('127.0.0.1'), SsrfBlockedError);
  assert.equal(connectCalls.length, 0);

  // Mixed DNS response inside GuardedSocket.connect must be blocked before opening socket
  const rebindSock = new GuardedSocket('rebind-later.example.com', 443);
  await assert.rejects(() => rebindSock.connect(), SsrfBlockedError);
  assert.equal(connectCalls.length, 0);

  // Clean public DNS resolution pins exact inspected IP (93.184.216.34) into net.Socket.connect
  const okSock = new GuardedSocket('safe.example.com', 443);
  await okSock.connect();
  assert.equal(connectCalls.length, 1);
  assert.deepEqual(connectCalls[0], { host: '93.184.216.34', port: 443, family: 4 });
  assert.deepEqual(targetConnectEvents, [
    { hostname: 'safe.example.com', ip: '93.184.216.34', port: 443, family: 4 },
  ]);
  await okSock.close();
});

test('Separate proxy origin serves Scramjet/Controller/SW/libcurl, rejects untrusted parent origins, and cannot call main API', async () => {
  clearObservedMainOrigins();

  const appConfig = {
    ...loadConfig(),
    port: 3000,
    mainAppOrigin: MAIN_ORIGIN,
    scramjetProxyOrigin: PROXY_ORIGIN,
    scramjetProxyPort: 3001,
    vbrowserPlusEnabled: true,
    wispTokenTtlMs: 60_000,
  };

  // Same-origin misconfiguration is rejected
  const sameOriginCfg = {
    ...appConfig,
    scramjetProxyOrigin: MAIN_ORIGIN,
  };
  const mockReq = {
    headers: { host: 'localhost:3000' },
    socket: {},
  } as unknown as http.IncomingMessage;
  assert.equal(resolveScramjetProxyOrigin(mockReq, sameOriginCfg).available, false);
  assert.equal(resolveScramjetProxyOrigin(mockReq, appConfig).proxyOrigin, PROXY_ORIGIN);

  const remoteProxyReq = {
    headers: { host: 'ais-dev-example.run.app', 'x-forwarded-proto': 'https' },
    socket: {},
  } as unknown as http.IncomingMessage;
  const noOriginCfg = { ...appConfig, scramjetProxyOrigin: undefined, isProduction: false };
  assert.equal(resolveScramjetProxyOrigin(remoteProxyReq, noOriginCfg).available, false);

  assert.equal(
    isProxyOriginRequest(
      { headers: { host: 'localhost:3000', origin: PROXY_ORIGIN }, socket: {} } as unknown as http.IncomingMessage,
      appConfig
    ),
    true
  );

  // 1. Shared token manager for proxy-origin Express app and main-origin API router
  const tokenManager = new WispTokenManager({ secret: 'api-test-secret', ttlMs: 60_000 });
  const proxyApp = createScramjetProxyApp(appConfig, tokenManager);
  const { server: proxyServer, port: proxyPort } = await startHttpServer(proxyApp);

  // 2. Test main-origin VBrowser+ API router
  const mainApiApp = express();
  mainApiApp.use('/', createVBrowserPlusRouter({ appConfig, tokenManager }));
  const { server: mainServer, port: mainPort } = await startHttpServer(mainApiApp);

  try {
    // Proxy origin serves /sw.js, /scramjet/scramjet.js, /scramjet/scramjet.wasm, /controller/controller.api.js, /libcurl/index.mjs
    const swRes = await fetch(`http://127.0.0.1:${proxyPort}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');
    const swText = await swRes.text();
    assert.match(swText, /controller\.sw\.js/);
    assert.match(swText, /shouldRoute/);

    const sjJsRes = await fetch(`http://127.0.0.1:${proxyPort}/scramjet/scramjet.js`);
    assert.equal(sjJsRes.status, 200);
    const sjWasmRes = await fetch(`http://127.0.0.1:${proxyPort}/scramjet/scramjet.wasm`);
    assert.equal(sjWasmRes.status, 200);
    assert.equal(sjWasmRes.headers.get('content-type'), 'application/wasm');

    const ctrlRes = await fetch(`http://127.0.0.1:${proxyPort}/controller/controller.api.js`);
    assert.equal(ctrlRes.status, 200);

    const libcurlRes = await fetch(`http://127.0.0.1:${proxyPort}/libcurl/index.mjs`);
    assert.equal(libcurlRes.status, 200);

    // Frame allows configured MAIN_ORIGIN and sets strict frame-ancestors
    const okFrameRes = await fetch(
      `http://127.0.0.1:${proxyPort}/vbrowser-plus/frame?mainOrigin=${encodeURIComponent(MAIN_ORIGIN)}`
    );
    assert.equal(okFrameRes.status, 200);
    const csp = okFrameRes.headers.get('content-security-policy') || '';
    assert.match(csp, new RegExp(`frame-ancestors ${MAIN_ORIGIN}`));

    // Frame rejects untrusted parent origin query param
    const evilFrameRes = await fetch(
      `http://127.0.0.1:${proxyPort}/vbrowser-plus/frame?mainOrigin=${encodeURIComponent('https://evil.example')}`
    );
    assert.equal(evilFrameRes.status, 403);

    // Proxy origin never exposes /api/*
    const apiOnProxyRes = await fetch(`http://127.0.0.1:${proxyPort}/api/vbrowser-plus/session`, {
      method: 'POST',
    });
    assert.equal(apiOnProxyRes.status, 404);

    // Main API rejects requests with Origin === PROXY_ORIGIN
    const crossOriginSessionRes = await fetch(`http://127.0.0.1:${mainPort}/api/vbrowser-plus/session`, {
      method: 'POST',
      headers: {
        Origin: PROXY_ORIGIN,
      },
    });
    assert.equal(crossOriginSessionRes.status, 403);

    // Frame allows encrypted ctx token for configured MAIN_ORIGIN and rejects tampered/evil ctx
    const { frameToken: validFrameToken } = tokenManager.mintFrameToken(MAIN_ORIGIN);
    const okCtxFrameRes = await fetch(
      `http://127.0.0.1:${proxyPort}/vbrowser-plus/frame?ctx=${encodeURIComponent(validFrameToken)}`
    );
    assert.equal(okCtxFrameRes.status, 200);
    assert.match(okCtxFrameRes.headers.get('content-security-policy') || '', new RegExp(`frame-ancestors ${MAIN_ORIGIN}`));

    const evilCtxFrameRes = await fetch(
      `http://127.0.0.1:${proxyPort}/vbrowser-plus/frame?ctx=${encodeURIComponent(tokenManager.mintFrameToken('https://evil.example').frameToken)}`
    );
    assert.equal(evilCtxFrameRes.status, 403);

    const badCtxFrameRes = await fetch(
      `http://127.0.0.1:${proxyPort}/vbrowser-plus/frame?ctx=not-a-valid-token`
    );
    assert.equal(badCtxFrameRes.status, 403);

    // Main API succeeds from main origin
    const sameOriginSessionRes = await fetch(`http://127.0.0.1:${mainPort}/api/vbrowser-plus/session`, {
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${mainPort}`,
        Origin: `http://127.0.0.1:${mainPort}`,
      },
    });
    assert.equal(sameOriginSessionRes.status, 200);
    const sessionJson = (await sameOriginSessionRes.json()) as {
      ok: boolean;
      token: string;
      frameToken: string;
      wispUrl: string;
      proxyOrigin: string;
    };
    assert.equal(sessionJson.ok, true);
    assert.equal(sessionJson.proxyOrigin, PROXY_ORIGIN);
    assert.ok(sessionJson.frameToken && !sessionJson.frameToken.includes('.'));
    assert.ok(sessionJson.wispUrl.endsWith('/'));
    assert.ok(tokenManager.verifyToken(sessionJson.token, PROXY_ORIGIN, { consumeUse: false }).valid);
    assert.ok(tokenManager.verifyFrameToken(sessionJson.frameToken).valid);
  } finally {
    await closeHttpServer(proxyServer);
    await closeHttpServer(mainServer);
  }
});

test('Explicit opt-in same-origin mode serves runtime routes alongside main API without self-blocking and keeps Wisp auth enforced', async () => {
  clearObservedMainOrigins();

  const sameOriginAppConfig = {
    ...loadConfig(),
    port: 3000,
    mainAppOrigin: undefined,
    scramjetProxyOrigin: undefined,
    scramjetProxyPort: 0,
    vbrowserPlusEnabled: true,
    vbrowserPlusAllowSameOrigin: true,
    wispTokenTtlMs: 60_000,
  };

  const tokenManager = new WispTokenManager({ secret: 'same-origin-test-secret', ttlMs: 60_000 });
  const { createScramjetRuntimeRouter } = await import('../vbrowserPlus/scramjetProxyApp.ts');
  const app = express();
  app.use('/', createVBrowserPlusRouter({ appConfig: sameOriginAppConfig, tokenManager }));
  app.use('/', createScramjetRuntimeRouter(sameOriginAppConfig, tokenManager));
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const { server, port } = await startHttpServer(app);
  attachWispGateway(server, { appConfig: sameOriginAppConfig, tokenManager });
  const origin = `http://127.0.0.1:${port}`;

  try {
    const configRes = await fetch(`${origin}/api/vbrowser-plus/config`);
    assert.equal(configRes.status, 200);
    const cfg = (await configRes.json()) as { available: boolean; sameOrigin: boolean; proxyOrigin: string };
    assert.equal(cfg.available, true);
    assert.equal(cfg.sameOrigin, true);
    assert.equal(cfg.proxyOrigin, origin);

    const sessionRes = await fetch(`${origin}/api/vbrowser-plus/session`, {
      method: 'POST',
      headers: { Origin: origin },
    });
    assert.equal(sessionRes.status, 200);
    const session = (await sessionRes.json()) as { token: string; sameOrigin: boolean; proxyOrigin: string };
    assert.equal(session.sameOrigin, true);
    assert.equal(session.proxyOrigin, origin);

    // Main API remains reachable from same origin
    const healthRes = await fetch(`${origin}/api/health`, { headers: { Origin: origin } });
    assert.equal(healthRes.status, 200);

    // Scramjet runtime assets and frame are served on the same origin
    const swRes = await fetch(`${origin}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');

    const frameRes = await fetch(`${origin}/vbrowser-plus/frame?mainOrigin=${encodeURIComponent(origin)}`);
    assert.equal(frameRes.status, 200);
    assert.match(frameRes.headers.get('content-security-policy') || '', new RegExp(`frame-ancestors ${origin}`));

    // Wisp still rejects missing/evil Origin and invalid token in same-origin mode
    const evilOriginUpgrade = await rawUpgradeStatus(port, `/wisp/${encodeURIComponent(session.token)}/`, {
      Origin: 'https://evil.example',
    });
    assert.equal(evilOriginUpgrade.statusCode, 401);

    const badTokenUpgrade = await rawUpgradeStatus(port, '/wisp/invalid.token/', { Origin: origin });
    assert.equal(badTokenUpgrade.statusCode, 401);

    // Valid token + matching main origin opens Wisp WebSocket
    const okUpgrade = await rawUpgradeStatus(port, `/wisp/${encodeURIComponent(session.token)}/`, {
      Origin: origin,
    });
    assert.equal(okUpgrade.statusCode, 101);
  } finally {
    await closeHttpServer(server);
  }
});

test('VBrowser+ ChaCha20-SIV URL codec encrypts URLs deterministically, stays URL-safe, and runs self-contained via toString()', async () => {
  const vm = await import('node:vm');
  const { buildSelfContainedCodecFunctionsSource, generateSessionCodecKeyHex } = await import(
    '../vbrowserPlus/urlCodec.ts'
  );

  const keyA = generateSessionCodecKeyHex();
  const keyB = generateSessionCodecKeyHex();
  assert.notEqual(keyA, keyB);

  const makeCodec = (keyHex: string) => {
    const { encodeSource, decodeSource } = buildSelfContainedCodecFunctionsSource(keyHex);
    const sandbox = { TextEncoder, TextDecoder, Uint8Array, Uint32Array, btoa, atob, parseInt, String };
    const encode = vm.runInNewContext(`(${encodeSource})`, sandbox) as (s: string) => string;
    const decode = vm.runInNewContext(`(${decodeSource})`, sandbox) as (s: string) => string;
    // Re-evaluate .toString() directly inside a fresh empty context to mimic Scramjet iframe/worker injection
    const encodeRebuilt = vm.runInNewContext(`(${encode.toString()})`, sandbox) as (s: string) => string;
    const decodeRebuilt = vm.runInNewContext(`(${decode.toString()})`, sandbox) as (s: string) => string;
    return { encode: encodeRebuilt, decode: decodeRebuilt };
  };

  const codecA = makeCodec(keyA);
  const codecB = makeCodec(keyB);

  const samples = [
    'https://example.com/',
    'https://example.com/search?q=秘密の検索&page=2',
    'https://react.dev/learn/thinking-in-react',
    'section-1',
    'a',
    'x'.repeat(300),
  ];

  assert.equal(codecA.encode(''), '');
  assert.equal(codecA.decode(''), '');

  for (const url of samples) {
    const enc1 = codecA.encode(url);
    const enc2 = codecA.encode(url);
    const encB = codecB.encode(url);

    // Deterministic per session (prevents Scramjet 307 redirect loops)
    assert.equal(enc1, enc2);
    // Distinct per session key
    assert.notEqual(enc1, encB);
    // Strictly URL-safe unpadded Base64url with no plaintext leakage
    assert.match(enc1, /^[A-Za-z0-9_-]+$/);
    if (url.includes('example.com')) {
      assert.equal(enc1.toLowerCase().includes('example'), false);
      assert.equal(enc1.toLowerCase().includes('https'), false);
    }
    // Exact round-trip
    assert.equal(codecA.decode(enc1), url);
    // Wrong session key fails SIV integrity check and does not decode plaintext
    assert.notEqual(codecB.decode(enc1), url);
  }
});

test('host.js parses cleanly and encrypts Scramjet $io/$rfs query params while restoring them before parseRequest', async () => {
  const vm = await import('node:vm');
  const appConfig = {
    ...loadConfig(),
    vbrowserPlusEnabled: true,
    vbrowserPlusAllowSameOrigin: true,
  };
  const tokenManager = new WispTokenManager({ secret: 'hostjs-test-secret', ttlMs: 60_000 });
  const proxyApp = createScramjetProxyApp(appConfig, tokenManager);
  const { server, port } = await startHttpServer(proxyApp);

  try {
    const res = await fetch(`http://127.0.0.1:${port}/vbrowser-plus/host.js`);
    assert.equal(res.status, 200);
    const hostJs = await res.text();
    // Must parse cleanly with zero syntax errors
    new vm.Script(hostJs, { filename: 'host.js' });

    const codecStart = hostJs.indexOf('const sessionCodec = {');
    const codecEnd = hostJs.indexOf('activeSessionCodec = sessionCodec;', codecStart);
    assert.ok(codecStart !== -1 && codecEnd !== -1, 'Expected embedded session codec in host.js');
    const codecBlock = hostJs.slice(codecStart, codecEnd);
    const helpersSrc = hostJs.slice(
      hostJs.indexOf('const SCRAMJET_PLAINTEXT_PARAM_RE'),
      hostJs.indexOf('function postToParent')
    );

    const sandbox = {
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      Uint32Array,
      btoa,
      atob,
      parseInt,
      String,
      RegExp,
      decodeURIComponent,
      encodeURIComponent,
    };
    const api = vm.runInNewContext(
      `(() => {
        ${codecBlock}
        ${helpersSrc}
        return { codec: sessionCodec, encryptScramjetSensitiveParamsInUrl, decryptScramjetSensitiveParamsInRequestUrl, maskScramjetParamsInText };
      })()`,
      sandbox
    ) as {
      codec: { encode: (s: string) => string; decode: (s: string) => string };
      encryptScramjetSensitiveParamsInUrl: (u: string, enc: (s: string) => string) => string;
      decryptScramjetSensitiveParamsInRequestUrl: (u: URL, dec: (s: string) => string) => URL;
      maskScramjetParamsInText: (t: string, enc: (s: string) => string) => { text: string; changed: boolean };
    };

    const rawRedirect =
      '/~/sj/abc/ENC?%24rfs=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D123&%24io=https%3A%2F%2Fwww.youtube.com&%24rfp=origin#HASH';
    const maskedRedirect = api.encryptScramjetSensitiveParamsInUrl(rawRedirect, api.codec.encode);
    assert.equal(maskedRedirect.toLowerCase().includes('youtube.com'), false);
    assert.equal(maskedRedirect.includes('%24eio='), true);
    assert.equal(maskedRedirect.includes('%24erfs='), true);
    assert.equal(maskedRedirect.endsWith('#HASH'), true);

    const restored = api.decryptScramjetSensitiveParamsInRequestUrl(
      new URL(`http://127.0.0.1:3001${maskedRedirect}`),
      api.codec.decode
    );
    assert.equal(restored.searchParams.get('$io'), 'https://www.youtube.com');
    assert.equal(restored.searchParams.get('$rfs'), 'https://www.youtube.com/watch?v=123');
    assert.equal(restored.searchParams.has('$eio'), false);
    assert.equal(restored.searchParams.has('$erfs'), false);
    assert.equal(restored.searchParams.get('$rfp'), 'origin');

    // HTML &amp;, JSON \u0026, and literal $io should all be encrypted; non-URL values left alone
    const html =
      '<a href="/~/sj/abc/ENC?%24rfp=origin&amp;%24io=https%3A%2F%2Fwww.youtube.com">go</a>' +
      '{"u":"/~/sj/abc/ENC?%24rfp=origin\\u0026%24io=https%3A%2F%2Fwww.youtube.com"}' +
      '?$io=123';
    const maskedHtml = api.maskScramjetParamsInText(html, api.codec.encode);
    assert.equal(maskedHtml.changed, true);
    assert.equal(maskedHtml.text.toLowerCase().includes('youtube.com'), false);
    assert.equal(maskedHtml.text.includes('?$io=123'), true);
    assert.equal(maskedHtml.text.includes('&amp;%24eio='), true);
    assert.equal(maskedHtml.text.includes('\\u0026%24eio='), true);
  } finally {
    await closeHttpServer(server);
  }
});
