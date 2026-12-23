import * as cheerio from 'cheerio';
import express, { Router } from 'express';
import { config } from '../config.ts';
import { decryptUrl } from '../crypto/aesGcm.ts';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import { validateChromiumRequestUrl } from '../headless/headlessGuard.ts';
import {
  HeadlessError,
  headlessManager,
  isValidHeadlessEngine,
} from '../headless/headlessManager.ts';
import type { HeadlessEngineId } from '../headless/headlessTypes.ts';
import { rewriteCssUrls } from '../proxy/cssRewriter.ts';
import { fetchWithSsrfGuard } from '../security/ssrfFetcher.ts';
import { logger } from '../utils/logger.ts';

const STOP_TOKEN_MAX_AGE_MS = 60_000;
const STOP_NONCE_TTL_MS = 120_000;
const MAX_STOP_NONCES = 2000;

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
  const usedStopNonces = new Map<string, number>();

  const pruneStopNonces = (now: number): void => {
    for (const [key, expiresAt] of usedStopNonces.entries()) {
      if (expiresAt <= now) {
        usedStopNonces.delete(key);
      }
    }
  };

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

  // Stop a specific headless engine (or all running engines) via encrypted GET
  router.get('/api/headless/engine/stop', requireSameOrigin, async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const sid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const encryptedToken = typeof req.query.u === 'string' ? req.query.u.trim() : '';

    if (!sid || !encryptedToken) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'Missing encrypted routing parameters.',
      });
      return;
    }

    const cryptoSession = keyExchangeManager.getSession(sid);
    if (!cryptoSession) {
      res.status(401).json({
        ok: false,
        code: 'SESSION_INVALID',
        error: 'Encryption session expired or invalid.',
      });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      const plaintext = decryptUrl(cryptoSession.aesKey, encryptedToken, sid);
      const parsed: unknown = JSON.parse(plaintext);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Payload must be a JSON object');
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      res.status(400).json({
        ok: false,
        code: 'INVALID_ENCRYPTED_PAYLOAD',
        error: 'Failed to decrypt stop command.',
      });
      return;
    }

    if (payload.action !== 'stop_headless') {
      res.status(400).json({
        ok: false,
        code: 'INVALID_ACTION',
        error: 'Unsupported encrypted action.',
      });
      return;
    }

    const ts = typeof payload.ts === 'number' ? payload.ts : NaN;
    const now = Date.now();
    if (!Number.isFinite(ts) || Math.abs(now - ts) > STOP_TOKEN_MAX_AGE_MS) {
      res.status(400).json({
        ok: false,
        code: 'PAYLOAD_EXPIRED',
        error: 'Encrypted stop command expired.',
      });
      return;
    }

    const nonce = typeof payload.nonce === 'string' ? payload.nonce.trim() : '';
    if (nonce.length < 12 || nonce.length > 128) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_NONCE',
        error: 'Invalid command nonce.',
      });
      return;
    }

    pruneStopNonces(now);
    const nonceKey = `${sid}:${nonce}`;
    if (usedStopNonces.has(nonceKey)) {
      res.status(409).json({
        ok: false,
        code: 'REPLAY_DETECTED',
        error: 'Encrypted stop command has already been used.',
      });
      return;
    }

    const rawEngine = typeof payload.engine === 'string' ? payload.engine.trim() : '';
    let engine: HeadlessEngineId | undefined;
    if (rawEngine && rawEngine !== 'all') {
      if (!isValidHeadlessEngine(rawEngine)) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_ENGINE',
          error: 'Unsupported browser engine. Use chromium or obscura.',
        });
        return;
      }
      engine = rawEngine;
    }

    if (usedStopNonces.size >= MAX_STOP_NONCES) {
      const oldestKey = usedStopNonces.keys().next().value;
      if (oldestKey) usedStopNonces.delete(oldestKey);
    }
    usedStopNonces.set(nonceKey, now + STOP_NONCE_TTL_MS);

    try {
      const status = await headlessManager.stopActiveEngine(engine);
      res.json({ ok: true, status });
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

  // Session-allowlisted, SSRF-guarded resource proxy for DOM Rendering Mode (CSS, images, fonts, SVG, media)
  router.get('/api/headless/dom/resource', requireSameOrigin, async (req, res) => {
    const sessionId = readSessionId(req);
    const token = typeof req.query.r === 'string' ? req.query.r.trim() : '';
    if (!sessionId || !token) {
      res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing sessionId or resource token' });
      return;
    }

    try {
      const { session, entry, store } = headlessManager.getDomResource(sessionId, token);

      if (session.blockHeavyMedia && entry.resourceType === 'media') {
        res.status(204).end();
        return;
      }

      const guard = await validateChromiumRequestUrl(entry.url, entry.resourceType);
      if (!guard.allowed) {
        res.status(403).json({ ok: false, code: 'SSRF_BLOCKED', error: guard.reason });
        return;
      }

      // Forward cookies from the headless browser context only server-side (never exposed to client)
      const headers: Record<string, string> = {
        Accept: '*/*',
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      };
      if (entry.referer && entry.referer !== 'about:blank') {
        headers.Referer = entry.referer;
      }
      try {
        const cookies = await session.context.cookies(entry.url);
        if (cookies.length > 0) {
          headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        }
      } catch {
        // Ignore cookie lookup failures for closed contexts
      }

      const upstream = await fetchWithSsrfGuard(entry.url, {
        headers,
        maxBytes: config.maxAssetBytes,
        timeoutMs: config.proxyTimeoutMs,
        allowedPorts: config.allowedPorts,
        maxRedirects: config.maxRedirects,
      });

      const contentType = (upstream.headers['content-type'] || 'application/octet-stream').toString();
      const mime = contentType.split(';')[0].trim().toLowerCase();

      res.setHeader('Cache-Control', 'private, max-age=120');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');

      if (mime === 'text/css' || entry.resourceType === 'stylesheet') {
        const rewritten = rewriteCssUrls(
          upstream.body.toString('utf8'),
          upstream.finalUrl || entry.url,
          (resolved) =>
            resolved.startsWith('data:')
              ? resolved
              : store.register(resolved, upstream.finalUrl || entry.url, 'other')
        );
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.status(upstream.statusCode).send(rewritten);
        return;
      }

      if (mime === 'image/svg+xml') {
        const $ = cheerio.load(upstream.body.toString('utf8'), { xmlMode: true });
        $('script, foreignObject').remove();
        $('*').each((_idx, el) => {
          const attribs = (el as unknown as { attribs?: Record<string, string> }).attribs;
          if (!attribs) return;
          for (const attrName of Object.keys(attribs)) {
            const lower = attrName.toLowerCase();
            const val = (attribs[attrName] || '').trim().toLowerCase();
            if (lower.startsWith('on') || val.startsWith('javascript:')) {
              $(el).removeAttr(attrName);
            }
          }
        });
        res.setHeader('Content-Type', 'image/svg+xml');
        res.status(upstream.statusCode).send(Buffer.from($.xml(), 'utf8'));
        return;
      }

      if (
        mime.startsWith('image/') ||
        mime.startsWith('font/') ||
        mime.startsWith('audio/') ||
        mime.startsWith('video/') ||
        mime === 'application/font-woff' ||
        mime === 'application/font-woff2' ||
        mime === 'application/vnd.ms-fontobject' ||
        mime === 'application/x-font-ttf' ||
        mime === 'application/x-font-woff' ||
        mime === 'application/octet-stream'
      ) {
        res.setHeader('Content-Type', contentType);
        res.status(upstream.statusCode).send(upstream.body);
        return;
      }

      // Block unexpected HTML/JS execution through the asset endpoint
      res.status(415).json({ ok: false, code: 'UNSUPPORTED_MEDIA', error: `Disallowed DOM resource MIME: ${mime}` });
    } catch (err) {
      sendHeadlessError(res, err);
    }
  });

  return router;
}
