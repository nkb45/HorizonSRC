import crypto from 'node:crypto';
import express, { Router } from 'express';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import { logger } from '../utils/logger.ts';

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function sendBridgePostMessage(
  res: express.Response,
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

function wantsJsonResponse(req: express.Request): boolean {
  if (req.query.format === 'json') return true;
  const accept = req.headers.accept;
  if (typeof accept === 'string' && accept.includes('application/json') && !accept.includes('text/html')) {
    return true;
  }
  return false;
}

function sendCryptoResponse(
  req: express.Request,
  res: express.Response,
  payload: Record<string, unknown>,
  status: number = 200
): void {
  if (wantsJsonResponse(req)) {
    res.status(status);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.json(payload);
    return;
  }
  sendBridgePostMessage(res, payload, status);
}

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.endsWith(':443')) return trimmed.slice(0, -4);
  if (trimmed.endsWith(':80')) return trimmed.slice(0, -3);
  return trimmed;
}

function isSameOriginPost(req: express.Request): boolean {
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

export function createCryptoRouter(): Router {
  const router = Router();
  const jsonParser = express.json({ limit: '16kb' });

  // Step 1 of ECDH handshake: hidden <iframe src="/api/crypto/bootstrap"> or JSON fallback
  router.get('/bootstrap', (req, res) => {
    const init = keyExchangeManager.createServerHandshake();
    logger.info('crypto.handshake.init');
    sendCryptoResponse(req, res, {
      type: 'HORIZON_SERVER_KEY',
      keyId: init.keyId,
      serverPublicKey: init.serverPublicKey,
      expiresAt: init.expiresAt,
    });
  });

  // Step 2 of ECDH handshake: native <form method="POST"> bridge or JSON fallback
  router.post('/exchange', jsonParser, (req, res) => {
    if (!isSameOriginPost(req)) {
      logger.warn('crypto.handshake.origin_mismatch', {
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
        forwardedHost:
          typeof req.headers['x-forwarded-host'] === 'string'
            ? req.headers['x-forwarded-host']
            : undefined,
      });
      sendCryptoResponse(
        req,
        res,
        { type: 'HORIZON_SESSION_ERROR', error: 'Origin mismatch' },
        403
      );
      return;
    }

    const keyId = typeof req.body?.keyId === 'string' ? req.body.keyId.trim() : '';
    const clientPublicKey =
      typeof req.body?.clientPublicKey === 'string' ? req.body.clientPublicKey.trim() : '';

    try {
      const completed = keyExchangeManager.completeHandshake(keyId, clientPublicKey);
      logger.info('crypto.handshake.complete');
      sendCryptoResponse(req, res, {
        type: 'HORIZON_SESSION_READY',
        sessionId: completed.sessionId,
        csrfSecret: completed.csrfSecret,
        expiresAt: completed.expiresAt,
      });
    } catch (err) {
      logger.warn('crypto.handshake.failed', {
        reason: err instanceof Error ? err.message : 'Handshake error',
      });
      sendCryptoResponse(
        req,
        res,
        {
          type: 'HORIZON_SESSION_ERROR',
          error: err instanceof Error ? err.message : 'Key exchange failed',
        },
        400
      );
    }
  });

  return router;
}
