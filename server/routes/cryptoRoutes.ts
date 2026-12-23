import crypto from 'node:crypto';
import { Router } from 'express';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import { logger } from '../utils/logger.ts';

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function sendBridgePostMessage(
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

function isSameOriginPost(req: import('express').Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const candidates = [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => part.trim()));
  try {
    const parsedOrigin = new URL(origin);
    return candidates.includes(parsedOrigin.host);
  } catch {
    return false;
  }
}

export function createCryptoRouter(): Router {
  const router = Router();

  // Step 1 of non-fetch ECDH handshake: loaded via hidden <iframe src="/api/crypto/bootstrap">
  router.get('/bootstrap', (_req, res) => {
    const init = keyExchangeManager.createServerHandshake();
    logger.info('crypto.handshake.init');
    sendBridgePostMessage(res, {
      type: 'HORIZON_SERVER_KEY',
      keyId: init.keyId,
      serverPublicKey: init.serverPublicKey,
      expiresAt: init.expiresAt,
    });
  });

  // Step 2 of non-fetch ECDH handshake: submitted via native <form method="POST" target="hs-handshake-frame">
  router.post('/exchange', (req, res) => {
    if (!isSameOriginPost(req)) {
      logger.warn('crypto.handshake.origin_mismatch');
      sendBridgePostMessage(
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
      sendBridgePostMessage(res, {
        type: 'HORIZON_SESSION_READY',
        sessionId: completed.sessionId,
        csrfSecret: completed.csrfSecret,
        expiresAt: completed.expiresAt,
      });
    } catch (err) {
      logger.warn('crypto.handshake.failed', {
        reason: err instanceof Error ? err.message : 'Handshake error',
      });
      sendBridgePostMessage(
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
