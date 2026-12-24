import express, { Router } from 'express';
import { type AppConfig, config as defaultConfig } from '../config.ts';
import { logger } from '../utils/logger.ts';
import {
  buildWispWsUrl,
  extractRequestHost,
  getMainRequestOrigin,
  isProxyOriginRequest,
  normalizeOrigin,
  registerObservedMainOrigin,
  resolveScramjetProxyOrigin,
} from '../vbrowserPlus/originHelper.ts';
import { SlidingWindowRateLimiter, type WispTokenManager } from '../vbrowserPlus/wispAuth.ts';

function isStrictSameOrigin(req: express.Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === 'null') return false;
  const host = extractRequestHost(req);
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export interface VBrowserPlusRouterDeps {
  appConfig?: AppConfig;
  tokenManager: WispTokenManager;
}

export function createVBrowserPlusRouter(deps: VBrowserPlusRouterDeps): Router {
  const router = Router();
  const appConfig = deps.appConfig ?? defaultConfig;
  const sessionRateLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: appConfig.wispTokenRateLimitPerMin,
  });

  const requireMainOriginOnly = (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');

    if (isProxyOriginRequest(req, appConfig) || !isStrictSameOrigin(req)) {
      res.status(403).json({
        ok: false,
        code: 'ORIGIN_DENIED',
        error: 'Cross-origin access is forbidden.',
      });
      return;
    }
    next();
  };

  router.get('/api/vbrowser-plus/config', requireMainOriginOnly, (req, res) => {
    const resolved = resolveScramjetProxyOrigin(req, appConfig);
    const mainOrigin = getMainRequestOrigin(req, appConfig);
    if (resolved.available && mainOrigin) {
      registerObservedMainOrigin(mainOrigin);
    }
    res.json({
      ok: true,
      enabled: appConfig.vbrowserPlusEnabled,
      available: resolved.available,
      proxyOrigin: resolved.proxyOrigin,
      mainOrigin,
      sameOrigin: resolved.sameOrigin,
      unavailableReason: resolved.reason,
      tokenTtlMs: appConfig.wispTokenTtlMs,
    });
  });

  router.post('/api/vbrowser-plus/session', requireMainOriginOnly, (req, res) => {
    const resolved = resolveScramjetProxyOrigin(req, appConfig);
    if (!resolved.available || !resolved.proxyOrigin) {
      res.status(503).json({
        ok: false,
        code: 'VBROWSER_PLUS_UNAVAILABLE',
        error: resolved.reason || 'VBrowser+ is not configured on a separate proxy origin.',
      });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = sessionRateLimiter.consume(clientIp);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'Too many VBrowser+ session token requests. Please retry shortly.',
      });
      return;
    }

    const mainOrigin = getMainRequestOrigin(req, appConfig);
    const normalizedProxy = normalizeOrigin(resolved.proxyOrigin);
    if (!mainOrigin || !normalizedProxy || (mainOrigin === normalizedProxy && !resolved.sameOrigin)) {
      res.status(500).json({
        ok: false,
        code: 'ORIGIN_SEPARATION_REQUIRED',
        error: 'Main origin and Scramjet proxy origin must be distinct.',
      });
      return;
    }

    registerObservedMainOrigin(mainOrigin);

    const { token, expiresAt } = deps.tokenManager.mintToken(normalizedProxy);
    const { frameToken } = deps.tokenManager.mintFrameToken(mainOrigin);
    const wispUrl = buildWispWsUrl(req, token, appConfig);

    logger.info('vbrowser_plus.session.minted', {
      proxyOrigin: normalizedProxy,
      sameOrigin: resolved.sameOrigin,
      expiresInMs: appConfig.wispTokenTtlMs,
    });

    res.json({
      ok: true,
      token,
      frameToken,
      expiresAt,
      ttlMs: appConfig.wispTokenTtlMs,
      wispUrl,
      proxyOrigin: normalizedProxy,
      mainOrigin,
      sameOrigin: resolved.sameOrigin,
    });
  });

  return router;
}
