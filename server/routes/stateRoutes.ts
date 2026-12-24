import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.ts';
import { decryptUrl } from '../crypto/aesGcm.ts';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import type { BookmarksRepository } from '../db/bookmarksRepo.ts';
import type { HistoryRepository } from '../db/historyRepo.ts';
import type { TabsRepository } from '../db/tabsRepo.ts';
import { validateTargetUrl } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';

interface StateRouterDeps {
  bookmarksRepo: BookmarksRepository;
  historyRepo: HistoryRepository;
  tabsRepo: TabsRepository;
}

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function sendStateBridge(
  res: import('express').Response,
  payload: Record<string, unknown>,
  status: number = 200
): void {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.status(status);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}';`
  );
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    `<!doctype html><html><head><meta charset="utf-8"></head><body><script nonce="${nonce}">` +
      `window.parent.postMessage(${safeJson(payload)}, window.location.origin);` +
      `</script></body></html>`
  );
}

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.endsWith(':443')) return trimmed.slice(0, -4);
  if (trimmed.endsWith(':80')) return trimmed.slice(0, -3);
  return trimmed;
}

function isSameOriginPost(req: import('express').Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const candidates = [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => normalizeHost(part)));
  if (candidates.length === 0) return false;
  try {
    const parsedOrigin = new URL(origin);
    return candidates.includes(normalizeHost(parsedOrigin.host));
  } catch {
    return false;
  }
}

function verifyMutationSession(
  req: import('express').Request
): { sessionId: string; aesKey: Buffer } | null {
  if (!isSameOriginPost(req)) return null;
  const sessionId = typeof req.body?.sid === 'string' ? req.body.sid.trim() : '';
  const csrfToken = typeof req.body?.csrf === 'string' ? req.body.csrf.trim() : '';
  if (!sessionId || !csrfToken) return null;

  const session = keyExchangeManager.getSession(sessionId);
  if (!session) return null;

  const a = Buffer.from(csrfToken, 'utf8');
  const b = Buffer.from(session.csrfSecret, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  return { sessionId: session.sessionId, aesKey: session.aesKey };
}

function buildSnapshotPayload(deps: StateRouterDeps): Record<string, unknown> {
  return {
    type: 'HORIZON_STATE_SYNC',
    bookmarks: deps.bookmarksRepo.listAll(),
    history: deps.historyRepo.listRecent(100),
    tabs: deps.tabsRepo.listAll(),
  };
}

export function createStateRouter(deps: StateRouterDeps): Router {
  const router = Router();

  // Read state via GET in hidden bridge iframe (zero fetch)
  router.get('/state/sync', (req, res) => {
    const sid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const session = keyExchangeManager.getSession(sid);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Invalid session' }, 401);
      return;
    }
    sendStateBridge(res, buildSnapshotPayload(deps));
  });

  // Add/update bookmark via native form POST
  router.post('/bookmarks/add', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }

    const encryptedUrl =
      typeof req.body?.encryptedUrl === 'string' ? req.body.encryptedUrl.trim() : '';
    const rawTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const rawFolder = typeof req.body?.folder === 'string' ? req.body.folder.trim() : 'default';

    try {
      const decrypted = decryptUrl(session.aesKey, encryptedUrl, session.sessionId);
      const parsed = validateTargetUrl(decrypted, config.allowedPorts);
      deps.bookmarksRepo.upsert(rawTitle || parsed.toString(), parsed.toString(), rawFolder);
      logger.info('bookmarks.upsert');
      sendStateBridge(res, buildSnapshotPayload(deps));
    } catch (err) {
      sendStateBridge(
        res,
        {
          type: 'HORIZON_STATE_ERROR',
          error: err instanceof Error ? err.message : 'Invalid bookmark URL',
        },
        400
      );
    }
  });

  router.post('/bookmarks/delete', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }

    const id = Number.parseInt(String(req.body?.id ?? ''), 10);
    if (!Number.isInteger(id) || id <= 0) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Invalid bookmark id' }, 400);
      return;
    }

    deps.bookmarksRepo.deleteById(id);
    logger.info('bookmarks.delete');
    sendStateBridge(res, buildSnapshotPayload(deps));
  });

  router.post('/history/delete', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }

    const id = Number.parseInt(String(req.body?.id ?? ''), 10);
    if (!Number.isInteger(id) || id <= 0) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Invalid history id' }, 400);
      return;
    }

    deps.historyRepo.deleteById(id);
    logger.info('history.delete');
    sendStateBridge(res, buildSnapshotPayload(deps));
  });

  router.post('/history/clear', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }

    deps.historyRepo.clearAll();
    logger.info('history.clear');
    sendStateBridge(res, buildSnapshotPayload(deps));
  });

  router.post('/tabs/sync', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }

    const rawTabsJson = typeof req.body?.tabsJson === 'string' ? req.body.tabsJson : '';
    try {
      const parsed = JSON.parse(rawTabsJson);
      if (!Array.isArray(parsed)) {
        throw new Error('Invalid tabs payload');
      }
      const cleaned = parsed
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => {
          const id = typeof item.id === 'string' ? item.id.trim() : '';
          const title = typeof item.title === 'string' ? item.title.trim() : 'New Tab';
          const isActive = Boolean(item.isActive);
          let url = '';
          if (typeof item.encryptedUrl === 'string' && item.encryptedUrl.trim()) {
            const dec = decryptUrl(session.aesKey, item.encryptedUrl.trim(), session.sessionId);
            url = validateTargetUrl(dec, config.allowedPorts).toString();
          }
          return { id, title, url, isActive };
        })
        .filter((t) => t.id.length > 0);

      deps.tabsRepo.replaceAll(cleaned);
      sendStateBridge(res, buildSnapshotPayload(deps));
    } catch {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Invalid tabs payload' }, 400);
    }
  });

  return router;
}
