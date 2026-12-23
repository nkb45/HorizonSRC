import type http from 'node:http';
import type net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { config } from '../config.ts';
import { resolveAndValidateDns } from '../security/ssrfFetcher.ts';
import { validateWebSocketUrl } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';
import { proxyDiagnostics } from '../utils/proxyDiagnostics.ts';
import { browserSessionStore } from './browserSessionStore.ts';

const WS_HEARTBEAT_INTERVAL_MS = 25_000;
const WS_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;
const WS_MAX_PAYLOAD_BYTES = 1024 * 1024; // 1 MB per message

const activeWsBySession = new Map<string, number>();
let activeWsTotal = 0;

function isAllowedWsOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === 'null') return true; // sandboxed proxy iframe (still requires valid bsid)
  const candidates = [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => part.trim()));
  try {
    return candidates.includes(new URL(origin).host);
  } catch {
    return false;
  }
}

function rejectUpgrade(socket: net.Socket | import('node:stream').Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  } catch {
    // ignore closed sockets
  }
}

export function attachWebSocketProxy(server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  });

  server.on('upgrade', async (req, socket, head) => {
    const reqUrlRaw = req.url || '';
    if (!reqUrlRaw.startsWith('/browser/ws')) {
      return; // leave non-proxy upgrade requests (if any) untouched
    }

    const startedAt = Date.now();
    let parsedReqUrl: URL;
    try {
      parsedReqUrl = new URL(reqUrlRaw, `http://${req.headers.host || 'localhost'}`);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (parsedReqUrl.pathname !== '/browser/ws') {
      return;
    }

    const bsid = (parsedReqUrl.searchParams.get('bsid') || '').trim();
    const targetRaw = (parsedReqUrl.searchParams.get('url') || '').trim();

    if (!isAllowedWsOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const session = browserSessionStore.getSession(bsid);
    if (!session) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = validateWebSocketUrl(targetRaw, config.allowedPorts);
    } catch (err) {
      proxyDiagnostics.record({
        sessionId: bsid,
        kind: 'ws',
        method: 'WS',
        originalUrl: targetRaw,
        proxiedUrl: '/browser/ws',
        statusCode: 403,
        durationMs: Date.now() - startedAt,
        ok: false,
        errorType: err instanceof Error ? err.name : 'BlockedUrl',
      });
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const perSession = activeWsBySession.get(bsid) ?? 0;
    if (activeWsTotal >= config.maxWsConnections || perSession >= config.maxWsPerSession) {
      proxyDiagnostics.record({
        sessionId: bsid,
        kind: 'ws',
        method: 'WS',
        originalUrl: targetUrl.toString(),
        proxiedUrl: '/browser/ws',
        statusCode: 429,
        durationMs: Date.now() - startedAt,
        ok: false,
        errorType: 'ConnectionLimit',
      });
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }

    let pinnedTarget: { address: string; family: 4 | 6 };
    try {
      pinnedTarget = await resolveAndValidateDns(targetUrl.hostname);
    } catch (err) {
      proxyDiagnostics.record({
        sessionId: bsid,
        kind: 'ws',
        method: 'WS',
        originalUrl: targetUrl.toString(),
        proxiedUrl: '/browser/ws',
        statusCode: 403,
        durationMs: Date.now() - startedAt,
        ok: false,
        errorType: err instanceof Error ? err.name : 'DnsBlocked',
      });
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      activeWsTotal += 1;
      activeWsBySession.set(bsid, (activeWsBySession.get(bsid) ?? 0) + 1);
      proxyDiagnostics.incWs();

      let cleaned = false;
      let upstreamWs: WebSocket | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let idleTimer: NodeJS.Timeout | null = null;
      let clientAlive = true;
      let upstreamAlive = true;

      const pendingClientMessages: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let pendingBytes = 0;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (idleTimer) clearTimeout(idleTimer);
        activeWsTotal = Math.max(0, activeWsTotal - 1);
        const cur = activeWsBySession.get(bsid) ?? 1;
        if (cur <= 1) activeWsBySession.delete(bsid);
        else activeWsBySession.set(bsid, cur - 1);
        proxyDiagnostics.decWs();
        if (upstreamWs && upstreamWs.readyState <= WebSocket.OPEN) {
          try { upstreamWs.close(1000); } catch { upstreamWs.terminate(); }
        }
        if (clientWs.readyState <= WebSocket.OPEN) {
          try { clientWs.close(1000); } catch { clientWs.terminate(); }
        }
      };

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          cleanup();
        }, WS_IDLE_TIMEOUT_MS);
        if (typeof idleTimer.unref === 'function') idleTimer.unref();
      };

      resetIdle();

      const httpEquivUrl = new URL(targetUrl.toString());
      httpEquivUrl.protocol = targetUrl.protocol === 'wss:' ? 'https:' : 'http:';
      const cookieHeader = session.cookieJar.getCookieHeader(httpEquivUrl);

      const protocolsHeader = req.headers['sec-websocket-protocol'];
      const subprotocols =
        typeof protocolsHeader === 'string'
          ? protocolsHeader
              .split(',')
              .map((p) => p.trim())
              .filter(Boolean)
          : undefined;

      const pinnedLookup = (
        _hostname: string,
        options: unknown,
        callback: (...args: unknown[]) => void
      ) => {
        const wantsAll =
          typeof options === 'object' &&
          options !== null &&
          'all' in options &&
          Boolean((options as { all?: boolean }).all);
        if (wantsAll) {
          callback(null, [{ address: pinnedTarget.address, family: pinnedTarget.family }]);
        } else {
          callback(null, pinnedTarget.address, pinnedTarget.family);
        }
      };

      const upstreamHeaders: Record<string, string> = {
        'User-Agent': 'HorizonSRC-Proxy/1.0',
      };
      if (cookieHeader) {
        upstreamHeaders['Cookie'] = cookieHeader;
      }

      upstreamWs = new WebSocket(targetUrl.toString(), subprotocols, {
        handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS,
        maxPayload: WS_MAX_PAYLOAD_BYTES,
        headers: upstreamHeaders,
        lookup: pinnedLookup as unknown as net.LookupFunction,
        autoSelectFamily: false,
      } as WebSocket.ClientOptions);

      upstreamWs.on('upgrade', (upgradeRes) => {
        if (upgradeRes.headers['set-cookie']) {
          session.cookieJar.setFromHeaders(upgradeRes.headers['set-cookie'], httpEquivUrl);
        }
      });

      upstreamWs.on('open', () => {
        proxyDiagnostics.record({
          sessionId: bsid,
          kind: 'ws',
          method: 'WS',
          originalUrl: targetUrl.toString(),
          proxiedUrl: '/browser/ws',
          statusCode: 101,
          durationMs: Date.now() - startedAt,
          streamed: true,
          ok: true,
        });
        logger.info('browser_proxy.ws.open', { statusCode: 101 });

        for (const msg of pendingClientMessages) {
          if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(msg.data, { binary: msg.isBinary });
          }
        }
        pendingClientMessages.length = 0;
        pendingBytes = 0;
      });

      upstreamWs.on('message', (data, isBinary) => {
        resetIdle();
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });

      upstreamWs.on('pong', () => {
        upstreamAlive = true;
      });

      upstreamWs.on('close', (code, reason) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          const safeCode = code >= 1000 && code <= 4999 && code !== 1004 && code !== 1005 && code !== 1006 ? code : 1000;
          try { clientWs.close(safeCode, reason.toString('utf8').slice(0, 100)); } catch { clientWs.close(1000); }
        }
        cleanup();
      });

      upstreamWs.on('error', (err) => {
        proxyDiagnostics.record({
          sessionId: bsid,
          kind: 'ws',
          method: 'WS',
          originalUrl: targetUrl.toString(),
          proxiedUrl: '/browser/ws',
          statusCode: 502,
          durationMs: Date.now() - startedAt,
          ok: false,
          errorType: err.name || 'WebSocketError',
        });
        logger.warn('browser_proxy.ws.error', { error: err.message });
        cleanup();
      });

      clientWs.on('message', (data, isBinary) => {
        resetIdle();
        if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        } else if (upstreamWs && upstreamWs.readyState === WebSocket.CONNECTING) {
          const size = Array.isArray(data)
            ? data.reduce((sum, b) => sum + b.length, 0)
            : Buffer.isBuffer(data)
              ? data.length
              : data.byteLength;
          if (pendingBytes + size <= WS_MAX_PAYLOAD_BYTES) {
            pendingClientMessages.push({ data, isBinary });
            pendingBytes += size;
          }
        }
      });

      clientWs.on('pong', () => {
        clientAlive = true;
      });

      clientWs.on('close', () => cleanup());
      clientWs.on('error', () => cleanup());

      heartbeatTimer = setInterval(() => {
        if (!clientAlive || !upstreamAlive) {
          cleanup();
          return;
        }
        clientAlive = false;
        upstreamAlive = false;
        try { clientWs.ping(); } catch { cleanup(); return; }
        try {
          if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.ping();
          } else {
            upstreamAlive = true;
          }
        } catch {
          cleanup();
        }
      }, WS_HEARTBEAT_INTERVAL_MS);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    });
  });

  return wss;
}
