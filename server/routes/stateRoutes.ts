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

function buildEmptySnapshotPayload(): Record<string, unknown> {
  return {
    type: 'HORIZON_STATE_SYNC',
    bookmarks: [],
    history: [],
    tabs: [],
  };
}

export function createStateRouter(_deps: StateRouterDeps): Router {
  const router = Router();

  // State is strictly client-side (IndexedDB per browser); never return shared server records.
  router.get('/state/sync', (req, res) => {
    const sid = typeof req.query.sid === 'string' ? req.query.sid.trim() : '';
    const session = keyExchangeManager.getSession(sid);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Invalid session' }, 401);
      return;
    }
    sendStateBridge(res, buildEmptySnapshotPayload());
  });

  // Disabled global mutations: bookmarks, history, and tabs are never stored in shared server memory.
  router.post('/bookmarks/add', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }
    sendStateBridge(res, buildEmptySnapshotPayload());
  });

  router.post('/bookmarks/delete', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }
    sendStateBridge(res, buildEmptySnapshotPayload());
  });

  router.post('/history/delete', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }
    sendStateBridge(res, buildEmptySnapshotPayload());
  });

  router.post('/history/clear', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }
    sendStateBridge(res, buildEmptySnapshotPayload());
  });

  router.post('/tabs/sync', (req, res) => {
    const session = verifyMutationSession(req);
    if (!session) {
      sendStateBridge(res, { type: 'HORIZON_STATE_ERROR', error: 'Unauthorized' }, 403);
      return;
    }
    sendStateBridge(res, buildEmptySnapshotPayload());
  });

  return router;
}
