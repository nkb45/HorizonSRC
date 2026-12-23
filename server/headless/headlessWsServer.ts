import type http from 'node:http';
import type net from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { logger } from '../utils/logger.ts';
import {
  type DomConsumer,
  type FrameConsumer,
  HeadlessError,
  headlessManager,
} from './headlessManager.ts';
import type {
  DomMirrorDelta,
  DomMirrorSnapshot,
  HeadlessClientCommand,
  HeadlessDiagnosticEntry,
  HeadlessServerEvent,
  HeadlessTabSnapshot,
} from './headlessTypes.ts';

const WS_HEARTBEAT_INTERVAL_MS = 25_000;
const WS_MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KB max per client command
const VALID_BUTTONS = new Set(['left', 'right', 'middle']);
const VALID_ACTIONS = new Set(['back', 'forward', 'reload', 'stop']);

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function getHostCandidates(req: http.IncomingMessage): string[] {
  return [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => part.trim()));
}

/**
 * Strict same-origin validation for the Headless Browser control channel.
 * Unlike the VBrowser iframe proxy, opaque 'null' origins are explicitly rejected.
 */
function isStrictSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === 'null') return false;
  const candidates = getHostCandidates(req);
  if (candidates.length === 0) return false;
  try {
    return candidates.includes(new URL(origin).host);
  } catch {
    return false;
  }
}

function rejectUpgrade(
  socket: net.Socket | import('node:stream').Duplex,
  status: number,
  text: string
): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  } catch {
    // ignore already-closed sockets
  }
}

function parseClientCommand(raw: unknown): HeadlessClientCommand | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const type = obj.type;

  switch (type) {
    case 'navigate':
      if (typeof obj.url !== 'string' || !obj.url.trim() || obj.url.length > 4096) return null;
      return { type: 'navigate', url: obj.url.trim() };

    case 'action':
      if (typeof obj.action !== 'string' || !VALID_ACTIONS.has(obj.action)) return null;
      return { type: 'action', action: obj.action as 'back' | 'forward' | 'reload' | 'stop' };

    case 'mouseMove':
      if (!isFiniteNum(obj.x) || !isFiniteNum(obj.y)) return null;
      return { type: 'mouseMove', x: obj.x, y: obj.y };

    case 'mouseDown':
      if (!isFiniteNum(obj.x) || !isFiniteNum(obj.y)) return null;
      return {
        type: 'mouseDown',
        x: obj.x,
        y: obj.y,
        button:
          typeof obj.button === 'string' && VALID_BUTTONS.has(obj.button)
            ? (obj.button as 'left' | 'right' | 'middle')
            : 'left',
        clickCount: isFiniteNum(obj.clickCount) ? Math.min(3, Math.max(1, Math.round(obj.clickCount))) : 1,
      };

    case 'mouseUp':
      if (!isFiniteNum(obj.x) || !isFiniteNum(obj.y)) return null;
      return {
        type: 'mouseUp',
        x: obj.x,
        y: obj.y,
        button:
          typeof obj.button === 'string' && VALID_BUTTONS.has(obj.button)
            ? (obj.button as 'left' | 'right' | 'middle')
            : 'left',
        clickCount: isFiniteNum(obj.clickCount) ? Math.min(3, Math.max(1, Math.round(obj.clickCount))) : 1,
      };

    case 'click':
      if (!isFiniteNum(obj.x) || !isFiniteNum(obj.y)) return null;
      return {
        type: 'click',
        x: obj.x,
        y: obj.y,
        button:
          typeof obj.button === 'string' && VALID_BUTTONS.has(obj.button)
            ? (obj.button as 'left' | 'right' | 'middle')
            : 'left',
        clickCount: isFiniteNum(obj.clickCount) ? Math.min(3, Math.max(1, Math.round(obj.clickCount))) : 1,
      };

    case 'wheel':
      if (!isFiniteNum(obj.deltaX) || !isFiniteNum(obj.deltaY)) return null;
      return {
        type: 'wheel',
        deltaX: obj.deltaX,
        deltaY: obj.deltaY,
        x: isFiniteNum(obj.x) ? obj.x : undefined,
        y: isFiniteNum(obj.y) ? obj.y : undefined,
      };

    case 'keyDown':
      if (typeof obj.key !== 'string' || obj.key.length === 0 || obj.key.length > 32) return null;
      return { type: 'keyDown', key: obj.key };

    case 'keyUp':
      if (typeof obj.key !== 'string' || obj.key.length === 0 || obj.key.length > 32) return null;
      return { type: 'keyUp', key: obj.key };

    case 'insertText':
      if (typeof obj.text !== 'string' || obj.text.length === 0) return null;
      return { type: 'insertText', text: obj.text.slice(0, 2000) };

    case 'resize':
      if (!isFiniteNum(obj.width) || !isFiniteNum(obj.height)) return null;
      return { type: 'resize', width: obj.width, height: obj.height };

    case 'setBlockMedia':
      return { type: 'setBlockMedia', enabled: Boolean(obj.enabled) };

    case 'screenshot':
      return { type: 'screenshot' };

    case 'domRequestSnapshot':
      return { type: 'domRequestSnapshot' };

    case 'domClick':
      if (!isFiniteNum(obj.nodeId)) return null;
      return {
        type: 'domClick',
        nodeId: Math.round(obj.nodeId),
        relX: isFiniteNum(obj.relX) ? obj.relX : undefined,
        relY: isFiniteNum(obj.relY) ? obj.relY : undefined,
        button:
          typeof obj.button === 'string' && VALID_BUTTONS.has(obj.button)
            ? (obj.button as 'left' | 'right' | 'middle')
            : 'left',
        clickCount: isFiniteNum(obj.clickCount) ? Math.min(3, Math.max(1, Math.round(obj.clickCount))) : 1,
        shift: Boolean(obj.shift),
        ctrl: Boolean(obj.ctrl),
        alt: Boolean(obj.alt),
        meta: Boolean(obj.meta),
      };

    case 'domPointer':
      if (
        !isFiniteNum(obj.nodeId) ||
        (obj.eventType !== 'move' && obj.eventType !== 'down' && obj.eventType !== 'up')
      ) {
        return null;
      }
      return {
        type: 'domPointer',
        eventType: obj.eventType,
        nodeId: Math.round(obj.nodeId),
        relX: isFiniteNum(obj.relX) ? obj.relX : undefined,
        relY: isFiniteNum(obj.relY) ? obj.relY : undefined,
        button:
          typeof obj.button === 'string' && VALID_BUTTONS.has(obj.button)
            ? (obj.button as 'left' | 'right' | 'middle')
            : 'left',
      };

    case 'domInput':
      if (!isFiniteNum(obj.nodeId)) return null;
      return {
        type: 'domInput',
        nodeId: Math.round(obj.nodeId),
        value: typeof obj.value === 'string' ? obj.value.slice(0, 8000) : undefined,
        checked: typeof obj.checked === 'boolean' ? obj.checked : undefined,
        selectedIndex: isFiniteNum(obj.selectedIndex) ? Math.round(obj.selectedIndex) : undefined,
      };

    case 'domKey':
      if (
        (obj.nodeId !== null && !isFiniteNum(obj.nodeId)) ||
        (obj.eventType !== 'down' && obj.eventType !== 'up') ||
        typeof obj.key !== 'string' ||
        obj.key.length === 0 ||
        obj.key.length > 32
      ) {
        return null;
      }
      return {
        type: 'domKey',
        nodeId: obj.nodeId === null ? null : Math.round(obj.nodeId),
        eventType: obj.eventType,
        key: obj.key,
        shift: Boolean(obj.shift),
        ctrl: Boolean(obj.ctrl),
        alt: Boolean(obj.alt),
        meta: Boolean(obj.meta),
      };

    case 'domPaste':
      if (
        (obj.nodeId !== null && !isFiniteNum(obj.nodeId)) ||
        typeof obj.text !== 'string' ||
        obj.text.length === 0
      ) {
        return null;
      }
      return {
        type: 'domPaste',
        nodeId: obj.nodeId === null ? null : Math.round(obj.nodeId),
        text: obj.text.slice(0, 2000),
      };

    case 'domScroll':
      if (
        (obj.nodeId !== null && !isFiniteNum(obj.nodeId)) ||
        !isFiniteNum(obj.x) ||
        !isFiniteNum(obj.y)
      ) {
        return null;
      }
      return {
        type: 'domScroll',
        nodeId: obj.nodeId === null ? null : Math.round(obj.nodeId),
        x: obj.x,
        y: obj.y,
      };

    case 'domFocus':
      if (obj.nodeId !== null && !isFiniteNum(obj.nodeId)) return null;
      return {
        type: 'domFocus',
        nodeId: obj.nodeId === null ? null : Math.round(obj.nodeId),
      };

    default:
      return null;
  }
}

function sendJsonEvent(
  ws: WebSocket,
  event: HeadlessServerEvent,
  compress = false
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(event), { compress });
  } catch {
    // ignore send failures on closing sockets
  }
}

export function attachHeadlessWebSocket(server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: {
      zlibDeflateOptions: {
        level: 3,
        memLevel: 7,
      },
      zlibInflateOptions: {
        chunkSize: 10 * 1024,
      },
      // Avoid context carryover across messages to keep per-connection RAM bounded
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      serverMaxWindowBits: 13,
      concurrencyLimit: 4,
      // Only compress payloads large enough to benefit (e.g., DOM snapshots/deltas)
      threshold: 1024,
    },
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrlRaw = req.url || '';
    if (!reqUrlRaw.startsWith('/headless/ws')) {
      return; // leave /browser/ws and other upgrade paths untouched
    }

    let parsed: URL;
    try {
      parsed = new URL(reqUrlRaw, `http://${req.headers.host || 'localhost'}`);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (parsed.pathname !== '/headless/ws') {
      return;
    }

    if (!isStrictSameOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const sessionId = (parsed.searchParams.get('hsid') || '').trim();
    const tabId = (parsed.searchParams.get('htab') || '').trim();
    const renderMode = parsed.searchParams.get('mode') === 'dom' ? 'dom' : 'screenshot';
    if (!sessionId || !tabId) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    try {
      headlessManager.getTab(sessionId, tabId);
    } catch (err) {
      const code = err instanceof HeadlessError ? err.statusCode : 401;
      rejectUpgrade(socket, code, code === 404 ? 'Not Found' : 'Unauthorized');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      let alive = true;
      let closed = false;

      let cleanupConsumer: () => void;

      if (renderMode === 'dom') {
        const domConsumer: DomConsumer = {
          onSnapshot: (snapshot: DomMirrorSnapshot) => {
            if (ws.bufferedAmount > 4 * 1024 * 1024) return;
            sendJsonEvent(ws, { type: 'dom_snapshot', snapshot }, true);
          },
          onDelta: (delta: DomMirrorDelta) => {
            if (ws.bufferedAmount > 2 * 1024 * 1024) return;
            sendJsonEvent(ws, { type: 'dom_delta', delta }, true);
          },
          onState: (tab: HeadlessTabSnapshot, cookieCount: number, blockHeavyMedia: boolean) => {
            sendJsonEvent(ws, { type: 'state', tab, cookieCount, blockHeavyMedia });
          },
          onDiagnostic: (entry: HeadlessDiagnosticEntry) => {
            sendJsonEvent(ws, { type: 'diagnostic', entry });
          },
          onError: (code: string, message: string) => {
            sendJsonEvent(ws, { type: 'error', code, message });
          },
        };
        cleanupConsumer = () => {
          void headlessManager.detachDomConsumer(sessionId, tabId, domConsumer);
        };
        void headlessManager.attachDomConsumer(sessionId, tabId, domConsumer).catch((err) => {
          const message = err instanceof Error ? err.message : 'Failed to attach DOM viewer';
          sendJsonEvent(ws, { type: 'error', code: 'ATTACH_FAILED', message });
          try { ws.close(1011); } catch { ws.terminate(); }
        });
      } else {
        const consumer: FrameConsumer = {
          onFrame: (frame) => {
            // Drop frames silently if the client socket is backpressured (> 2 MB buffered)
            if (ws.bufferedAmount > 2 * 1024 * 1024) return;
            // Skip zlib for already-compressed JPEG frames to avoid wasted CPU
            sendJsonEvent(
              ws,
              {
                type: 'frame',
                data: frame.data,
                width: frame.width,
                height: frame.height,
                ts: frame.ts,
              },
              false
            );
          },
          onState: (tab: HeadlessTabSnapshot, cookieCount: number, blockHeavyMedia: boolean) => {
            sendJsonEvent(ws, {
              type: 'state',
              tab,
              cookieCount,
              blockHeavyMedia,
            });
          },
          onDiagnostic: (entry: HeadlessDiagnosticEntry) => {
            sendJsonEvent(ws, {
              type: 'diagnostic',
              entry,
            });
          },
          onError: (code: string, message: string) => {
            sendJsonEvent(ws, {
              type: 'error',
              code,
              message,
            });
          },
        };
        cleanupConsumer = () => {
          void headlessManager.detachConsumer(sessionId, tabId, consumer);
        };
        void headlessManager.attachConsumer(sessionId, tabId, consumer).catch((err) => {
          const message = err instanceof Error ? err.message : 'Failed to attach viewer';
          sendJsonEvent(ws, { type: 'error', code: 'ATTACH_FAILED', message });
          try { ws.close(1011); } catch { ws.terminate(); }
        });
      }

      let commandQueue: Promise<void> = Promise.resolve();

      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let parsedCmd: unknown;
        try {
          parsedCmd = JSON.parse(data.toString('utf8'));
        } catch {
          sendJsonEvent(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid command payload' });
          return;
        }
        const cmd = parseClientCommand(parsedCmd);
        if (!cmd) return;

        // Serialize input/navigation commands in order so clicks, typing, and resize never race
        commandQueue = commandQueue
          .then(() => headlessManager.handleCommand(sessionId, tabId, cmd))
          .catch((err) => {
            const code = err instanceof HeadlessError ? err.code : 'COMMAND_FAILED';
            const message = err instanceof Error ? err.message : 'Command failed';
            sendJsonEvent(ws, { type: 'error', code, message });
          });
      });

      ws.on('pong', () => {
        alive = true;
      });

      const heartbeat = setInterval(() => {
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }, WS_HEARTBEAT_INTERVAL_MS);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        cleanupConsumer();
      };

      ws.on('close', cleanup);
      ws.on('error', () => {
        logger.warn('headless.ws.client_error');
        cleanup();
      });
    });
  });

  return wss;
}
