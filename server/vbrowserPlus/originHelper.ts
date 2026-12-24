import type http from 'node:http';
import type express from 'express';
import type { AppConfig } from '../config.ts';

export interface ScramjetOriginResolution {
  available: boolean;
  proxyOrigin: string | null;
  sameOrigin: boolean;
  reason: string | null;
}

export function normalizeOrigin(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function extractRequestProto(req: http.IncomingMessage): 'http' | 'https' {
  const forwarded = req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0].trim().toLowerCase();
    if (first === 'https') return 'https';
    if (first === 'http') return 'http';
  }
  const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  return encrypted ? 'https' : 'http';
}

export function extractRequestHost(req: http.IncomingMessage): string | null {
  const forwardedHost = req.headers['x-forwarded-host'];
  const rawHost =
    typeof forwardedHost === 'string' && forwardedHost.trim()
      ? forwardedHost.split(',')[0].trim()
      : typeof req.headers.host === 'string'
        ? req.headers.host.trim()
        : '';
  if (!rawHost) return null;
  return rawHost.toLowerCase();
}

export function getMainRequestOrigin(req: http.IncomingMessage, appConfig: AppConfig): string | null {
  const host = extractRequestHost(req) ?? `localhost:${appConfig.port}`;
  const proto = extractRequestProto(req);
  return normalizeOrigin(`${proto}://${host}`);
}

export function extractHostnameFromHostHeader(hostHeader: string): string {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return hostHeader.split(':')[0].toLowerCase();
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

export function resolveScramjetProxyOrigin(
  req: http.IncomingMessage,
  appConfig: AppConfig
): ScramjetOriginResolution {
  if (!appConfig.vbrowserPlusEnabled) {
    return {
      available: false,
      proxyOrigin: null,
      sameOrigin: false,
      reason: 'VBrowser+ is disabled by server configuration (VBROWSER_PLUS_ENABLED=false).',
    };
  }

  const mainOrigin = getMainRequestOrigin(req, appConfig);
  const configured = normalizeOrigin(appConfig.scramjetProxyOrigin);
  if (configured) {
    if (mainOrigin && configured === mainOrigin) {
      if (appConfig.vbrowserPlusAllowSameOrigin) {
        return {
          available: true,
          proxyOrigin: configured,
          sameOrigin: true,
          reason: null,
        };
      }
      return {
        available: false,
        proxyOrigin: null,
        sameOrigin: false,
        reason: 'SCRAMJET_PROXY_ORIGIN must be a separate origin from the main app.',
      };
    }
    return {
      available: true,
      proxyOrigin: configured,
      sameOrigin: false,
      reason: null,
    };
  }

  if (appConfig.scramjetProxyPort > 0 && appConfig.scramjetProxyPort !== appConfig.port) {
    const reqHost = extractRequestHost(req) ?? `localhost:${appConfig.port}`;
    const hostname = extractHostnameFromHostHeader(reqHost);
    const proto = extractRequestProto(req);
    const isDirectDevPort =
      !appConfig.isProduction &&
      proto === 'http' &&
      reqHost.endsWith(`:${appConfig.port}`);

    if (isLoopbackHostname(hostname) || isDirectDevPort) {
      const targetProto = isLoopbackHostname(hostname) ? 'http' : proto;
      const formattedHost = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
      const derived = normalizeOrigin(`${targetProto}://${formattedHost}:${appConfig.scramjetProxyPort}`);
      if (derived && derived !== mainOrigin) {
        return {
          available: true,
          proxyOrigin: derived,
          sameOrigin: false,
          reason: null,
        };
      }
    }

    if (appConfig.vbrowserPlusAllowSameOrigin && mainOrigin) {
      return {
        available: true,
        proxyOrigin: mainOrigin,
        sameOrigin: true,
        reason: null,
      };
    }

    if (!isLoopbackHostname(hostname)) {
      return {
        available: false,
        proxyOrigin: null,
        sameOrigin: false,
        reason:
          'VBrowser+ requires a separate origin (SCRAMJET_PROXY_ORIGIN). Single-hostname HTTPS preview/reverse-proxy URLs cannot expose port ' +
          `${appConfig.scramjetProxyPort} directly; set SCRAMJET_PROXY_ORIGIN or open locally via http://localhost:${appConfig.port}.`,
      };
    }
  }

  if (appConfig.vbrowserPlusAllowSameOrigin && mainOrigin) {
    return {
      available: true,
      proxyOrigin: mainOrigin,
      sameOrigin: true,
      reason: null,
    };
  }

  return {
    available: false,
    proxyOrigin: null,
    sameOrigin: false,
    reason:
      'SCRAMJET_PROXY_ORIGIN is not configured. VBrowser+ requires a separate origin for the Scramjet proxy.',
  };
}

export function isProxyOriginHostMatch(
  req: http.IncomingMessage,
  appConfig: AppConfig
): boolean {
  const configured = normalizeOrigin(appConfig.scramjetProxyOrigin);
  if (!configured) return false;
  const reqHost = extractRequestHost(req);
  if (!reqHost) return false;
  try {
    const proxyHost = new URL(configured).host.toLowerCase();
    return reqHost === proxyHost;
  } catch {
    return false;
  }
}

export function isProxyOriginRequest(
  req: express.Request | http.IncomingMessage,
  appConfig: AppConfig
): boolean {
  const reqOrigin = normalizeOrigin(
    typeof req.headers.origin === 'string' ? req.headers.origin : null
  );
  if (!reqOrigin) return false;
  const resolved = resolveScramjetProxyOrigin(req, appConfig);
  if (resolved.sameOrigin) {
    return false;
  }
  if (resolved.proxyOrigin && reqOrigin === resolved.proxyOrigin) {
    return true;
  }
  const configured = normalizeOrigin(appConfig.scramjetProxyOrigin);
  return Boolean(configured && reqOrigin === configured && configured !== getMainRequestOrigin(req, appConfig));
}

export function buildWispWsUrl(
  req: http.IncomingMessage,
  token: string,
  appConfig: AppConfig
): string {
  const proto = extractRequestProto(req) === 'https' ? 'wss' : 'ws';
  const host = extractRequestHost(req) ?? `localhost:${appConfig.port}`;
  return `${proto}://${host}/wisp/${encodeURIComponent(token)}/`;
}

const observedMainOrigins = new Set<string>();

export function registerObservedMainOrigin(origin: string | null | undefined): void {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return;
  observedMainOrigins.add(normalized);
  while (observedMainOrigins.size > 32) {
    const oldest = observedMainOrigins.values().next().value;
    if (!oldest) break;
    observedMainOrigins.delete(oldest);
  }
}

export function clearObservedMainOrigins(): void {
  observedMainOrigins.clear();
}

export function resolveAllowedMainOriginForProxy(
  req: http.IncomingMessage,
  appConfig: AppConfig,
  requestedOrigin?: string | null
): string | null {
  const proxyReqOrigin = getMainRequestOrigin(req, appConfig);
  const candidates: string[] = [];

  if (appConfig.mainAppOrigin) {
    candidates.push(appConfig.mainAppOrigin.toLowerCase());
  } else {
    const renderUrl = normalizeOrigin(process.env.RENDER_EXTERNAL_URL);
    if (renderUrl) {
      candidates.push(renderUrl);
    }

    const reqHost = extractRequestHost(req);
    if (reqHost && appConfig.scramjetProxyPort > 0) {
      const hostname = extractHostnameFromHostHeader(reqHost);
      if (isLoopbackHostname(hostname)) {
        const formatted = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
        const loopbackMain = normalizeOrigin(`http://${formatted}:${appConfig.port}`);
        if (loopbackMain) candidates.push(loopbackMain);
      }
    }

    for (const observed of observedMainOrigins) {
      candidates.push(observed);
    }

    if (appConfig.vbrowserPlusAllowSameOrigin && proxyReqOrigin) {
      candidates.push(proxyReqOrigin);
    }
  }

  const validCandidates = Array.from(new Set(candidates)).filter(
    (c) => appConfig.vbrowserPlusAllowSameOrigin || !proxyReqOrigin || c !== proxyReqOrigin
  );

  if (validCandidates.length === 0) {
    return null;
  }

  const normalizedRequested = normalizeOrigin(requestedOrigin);
  if (normalizedRequested) {
    return validCandidates.includes(normalizedRequested) ? normalizedRequested : null;
  }

  return validCandidates[0];
}
