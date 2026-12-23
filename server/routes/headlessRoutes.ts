import express, { Router } from 'express';
import {
  HeadlessError,
  headlessManager,
  isValidHeadlessEngine,
} from '../headless/headlessManager.ts';
import type { HeadlessEngineId } from '../headless/headlessTypes.ts';
import { logger } from '../utils/logger.ts';

function getHostCandidates(req: express.Request): string[] {
  return [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => part.trim()));
}

function isStrictSameOrigin(req: express.Request): boolean {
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

function requireSameOrigin(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!isStrictSameOrigin(req)) {
    res.status(403).json({ ok: false, code: 'ORIGIN_DENIED', error: 'Origin mismatch' });
    return;
  }
  next();
}

function sendHeadlessError(res: express.Response, err: unknown): void {
  if (err instanceof HeadlessError) {
    res.status(err.statusCode).json({
      ok: false,
      code: err.code,
      error: err.message,
    });
    return;
  }
  logger.warn('headless.route.error', {
    reason: err instanceof Error ? err.message : 'unknown',
  });
  res.status(500).json({
    ok: false,
    code: 'HEADLESS_ERROR',
    error: 'Headless Browser operation failed.',
  });
}

function readSessionId(req: express.Request): string {
  const header = req.headers['x-horizon-headless-session'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  if (typeof req.query.hsid === 'string' && req.query.hsid.trim()) return req.query.hsid.trim();
  if (req.body && typeof req.body.sessionId === 'string' && req.body.sessionId.trim()) {
    return req.body.sessionId.trim();
  }
  return '';
}

export function createHeadlessRouter(): Router {
  const router = Router();
  const jsonParser = express.json({ limit: '64kb' });

  // Render / orchestrator health check endpoint (no sensitive internals)
  router.get('/api/health', (_req, res) => {
    const status = headlessManager.getStatus();
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      ok: true,
      uptimeSec: Math.round(process.uptime()),
      memoryRssMb: status.memoryRssMb,
      headless: {
        enabled: status.enabled,
        available: status.available,
        browserRunning: status.browserRunning,
        activeEngine: status.activeEngine,
        activeSessions: status.activeSessions,
        activeTabs: status.activeTabs,
        memoryPressure: status.memoryPressure,
      },
    });
  });

  // Detailed non-sensitive Headless runtime availability & limits
  router.get('/api/headless/status', requireSameOrigin, (_req, res) => {
    res.json({ ok: true, status: headlessManager.getStatus() });
  });

  // Create an isolated BrowserContext session on the selected engine (strictly 1 active engine at a time)
  router.post('/api/headless/session', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      let engine: HeadlessEngineId | undefined;
      if (req.body && req.body.engine !== undefined && req.body.engine !== '') {
        if (!isValidHeadlessEngine(req.body.engine)) {
          res.status(400).json({
            ok: false,
            code: 'INVALID_ENGINE',
            error: 'Unsupported browser engine. Use chromium or obscura.',
          });
          return;
        }
        engine = req.body.engine;
      }
      const replaceActive = Boolean(req.body?.replaceActive);
      const session = await headlessManager.createSession({ engine, replaceActive });
      res.status(201).json({ ok: true, ...session });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Read session snapshot (tab states, cookie count, scrubbed diagnostics)
  router.get('/api/headless/session/info', requireSameOrigin, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const info = await headlessManager.getSessionInfo(sessionId);
      res.json({ ok: true, ...info });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Clear cookies in caller's isolated Chromium BrowserContext
  router.post('/api/headless/session/clear-cookies', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const cookieCount = await headlessManager.clearSessionCookies(sessionId);
      res.json({ ok: true, cookieCount });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Toggle heavy media blocking for caller's session (saves RAM/bandwidth)
  router.post('/api/headless/session/media', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const enabled = Boolean(req.body?.enabled);
      const blockHeavyMedia = headlessManager.setSessionBlockHeavyMedia(sessionId, enabled);
      res.json({ ok: true, blockHeavyMedia });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Destroy a session (and close Chromium when no sessions remain)
  router.delete('/api/headless/session', requireSameOrigin, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const destroyed = await headlessManager.destroySession(sessionId);
      res.json({ ok: true, destroyed });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Also support POST /api/headless/session/destroy for sendBeacon / simple clients
  router.post('/api/headless/session/destroy', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (sessionId) {
        await headlessManager.destroySession(sessionId);
      }
      res.json({ ok: true });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Create a new tab inside a Headless session
  router.post('/api/headless/tabs', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      const requestedTabId =
        typeof req.body?.tabId === 'string' ? req.body.tabId.trim() : undefined;
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const tab = await headlessManager.createTab(sessionId, requestedTabId);
      res.status(201).json({ ok: true, tab });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Close a Headless tab
  router.delete('/api/headless/tabs/:tabId', requireSameOrigin, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const closed = await headlessManager.closeTab(sessionId, req.params.tabId);
      const sessionDestroyed = !headlessManager.hasSession(sessionId);
      res.json({ ok: true, closed, sessionDestroyed });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Navigate a Headless tab to a validated public http/https URL
  router.post('/api/headless/tabs/:tabId/navigate', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!sessionId || !rawUrl) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_REQUEST',
          error: 'Missing sessionId or url',
        });
        return;
      }
      const tab = await headlessManager.navigateTab(sessionId, req.params.tabId, rawUrl);
      res.json({ ok: true, tab });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // Perform back / forward / reload / stop action on a Headless tab
  router.post('/api/headless/tabs/:tabId/action', requireSameOrigin, jsonParser, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      const action = typeof req.body?.action === 'string' ? req.body.action.trim() : '';
      if (
        !sessionId ||
        (action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'stop')
      ) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_REQUEST',
          error: 'Missing sessionId or invalid action',
        });
        return;
      }
      const tab = await headlessManager.performAction(sessionId, req.params.tabId, action);
      res.json({ ok: true, tab });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  // HTTP JPEG screenshot fallback when WebSocket streaming is unavailable
  router.get('/api/headless/tabs/:tabId/screenshot', requireSameOrigin, async (req, res) => {
    try {
      const sessionId = readSessionId(req);
      if (!sessionId) {
        res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId' });
        return;
      }
      const buf = await headlessManager.captureScreenshot(sessionId, req.params.tabId);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(buf);
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  return router;
}
