import * as cheerio from 'cheerio';
import { config } from '../config.ts';
import {
  type AllowedHttpMethod,
  fetchWithSsrfGuard,
} from '../security/ssrfFetcher.ts';
import { validateTargetUrl } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';
import { rewriteBrowserHtmlDocument } from './browserHtmlRewriter.ts';
import { type BrowserSession, browserSessionStore } from './browserSessionStore.ts';
import { rewriteCssUrls } from './cssRewriter.ts';

export class BrowserProxyAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserProxyAuthError';
  }
}

export type BrowserPageResult =
  | { kind: 'html'; statusCode: number; html: string; title: string; finalUrl: string }
  | { kind: 'css'; statusCode: number; css: string; contentType: string }
  | { kind: 'binary'; statusCode: number; body: Buffer; contentType: string };

export interface BrowserAssetResult {
  statusCode: number;
  body: Buffer;
  contentType: string;
}

export interface BrowserApiRequest {
  sessionId: string;
  targetUrl: string;
  method: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

export interface BrowserApiResult {
  status: number;
  finalUrl: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

const ALLOWED_METHODS = new Set<AllowedHttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'strict-transport-security',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
]);

function requireSession(sessionId: string): BrowserSession {
  const session = browserSessionStore.getSession(sessionId);
  if (!session) {
    throw new BrowserProxyAuthError('Browser session expired or invalid.');
  }
  return session;
}

function decryptTarget(session: BrowserSession, encryptedToken: string): string {
  let decrypted: string;
  try {
    decrypted = browserSessionStore.decryptUrlForSession(session, encryptedToken);
  } catch {
    throw new BrowserProxyAuthError('Encrypted URL token verification failed.');
  }
  return validateTargetUrl(decrypted, config.allowedPorts).toString();
}

function sanitizeSvgBuffer(rawSvg: Buffer): Buffer {
  const $ = cheerio.load(rawSvg.toString('utf8'), { xmlMode: true });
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
  return Buffer.from($.xml(), 'utf8');
}

function rewriteAssetUrl(session: BrowserSession, assetUrl: string): string {
  const enc = browserSessionStore.encryptUrlForSession(session, assetUrl);
  return `/browser/asset?bsid=${encodeURIComponent(session.sessionId)}&u=${encodeURIComponent(enc)}`;
}

export async function handleBrowserPageRequest(params: {
  sessionId: string;
  encryptedToken: string;
  tabId: string;
  proxyOrigin: string;
  method?: AllowedHttpMethod;
  extraQuery?: Record<string, string | string[] | undefined>;
  requestHeaders?: Record<string, string>;
  requestBody?: Buffer;
}): Promise<BrowserPageResult> {
  const session = requireSession(params.sessionId);
  const baseTarget = decryptTarget(session, params.encryptedToken);

  const urlObj = new URL(baseTarget);
  if (params.extraQuery) {
    for (const [k, v] of Object.entries(params.extraQuery)) {
      if (k === 'bsid' || k === 'u' || k === 'btab' || k === 'r') continue;
      if (typeof v === 'string') urlObj.searchParams.append(k, v);
      else if (Array.isArray(v)) {
        for (const item of v) urlObj.searchParams.append(k, item);
      }
    }
  }

  const finalTarget = validateTargetUrl(urlObj.toString(), config.allowedPorts).toString();
  const upstream = await fetchWithSsrfGuard(finalTarget, {
    timeoutMs: config.proxyTimeoutMs,
    maxBytes: config.maxResponseBytes,
    maxRedirects: config.maxRedirects,
    allowedPorts: config.allowedPorts,
    method: params.method ?? 'GET',
    headers: params.requestHeaders,
    body: params.requestBody,
    cookieJar: session.cookieJar,
  });

  const mime = upstream.contentType.split(';')[0].trim().toLowerCase();

  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    const rewritten = rewriteBrowserHtmlDocument(upstream.body.toString('utf8'), {
      baseUrl: upstream.finalUrl,
      sessionId: session.sessionId,
      tabId: params.tabId,
      proxyOrigin: params.proxyOrigin,
      encryptTargetUrl: (nextUrl) => browserSessionStore.encryptUrlForSession(session, nextUrl),
    });

    logger.info('browser_proxy.page.ok', {
      statusCode: upstream.statusCode,
      bytes: upstream.body.length,
    });

    return {
      kind: 'html',
      statusCode: upstream.statusCode,
      html: rewritten.html,
      title: rewritten.title,
      finalUrl: upstream.finalUrl,
    };
  }

  if (mime === 'text/css') {
    return {
      kind: 'css',
      statusCode: upstream.statusCode,
      css: rewriteCssUrls(upstream.body.toString('utf8'), upstream.finalUrl, (assetUrl) =>
        rewriteAssetUrl(session, assetUrl)
      ),
      contentType: upstream.contentType,
    };
  }

  const safeBody = mime === 'image/svg+xml' ? sanitizeSvgBuffer(upstream.body) : upstream.body;
  return {
    kind: 'binary',
    statusCode: upstream.statusCode,
    body: safeBody,
    contentType: upstream.contentType,
  };
}

export async function handleBrowserAssetRequest(
  sessionId: string,
  encryptedToken: string
): Promise<BrowserAssetResult> {
  const session = requireSession(sessionId);
  const targetUrl = decryptTarget(session, encryptedToken);

  const upstream = await fetchWithSsrfGuard(targetUrl, {
    timeoutMs: config.proxyTimeoutMs,
    maxBytes: config.maxAssetBytes,
    maxRedirects: config.maxRedirects,
    allowedPorts: config.allowedPorts,
    cookieJar: session.cookieJar,
  });

  const mime = upstream.contentType.split(';')[0].trim().toLowerCase();

  if (mime === 'text/css') {
    const rewrittenCss = rewriteCssUrls(
      upstream.body.toString('utf8'),
      upstream.finalUrl,
      (assetUrl) => rewriteAssetUrl(session, assetUrl)
    );
    return {
      statusCode: upstream.statusCode,
      body: Buffer.from(rewrittenCss, 'utf8'),
      contentType: 'text/css; charset=utf-8',
    };
  }

  if (mime === 'image/svg+xml') {
    return {
      statusCode: upstream.statusCode,
      body: sanitizeSvgBuffer(upstream.body),
      contentType: 'image/svg+xml; charset=utf-8',
    };
  }

  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return {
      statusCode: 415,
      body: Buffer.from('Blocked HTML content on asset endpoint', 'utf8'),
      contentType: 'text/plain; charset=utf-8',
    };
  }

  return {
    statusCode: upstream.statusCode,
    body: upstream.body,
    contentType: upstream.contentType,
  };
}

export async function handleBrowserApiProxyRequest(
  req: BrowserApiRequest
): Promise<BrowserApiResult> {
  const session = requireSession(req.sessionId);
  const validated = validateTargetUrl(req.targetUrl, config.allowedPorts);

  const upperMethod = String(req.method || 'GET').toUpperCase() as AllowedHttpMethod;
  const method: AllowedHttpMethod = ALLOWED_METHODS.has(upperMethod) ? upperMethod : 'GET';

  let bodyBuf: Buffer | undefined;
  if (req.bodyBase64 && method !== 'GET' && method !== 'HEAD') {
    const decoded = Buffer.from(req.bodyBase64, 'base64');
    if (decoded.length > config.maxResponseBytes) {
      throw new Error('Request body exceeds limit');
    }
    bodyBuf = decoded;
  }

  const upstream = await fetchWithSsrfGuard(validated.toString(), {
    timeoutMs: config.proxyTimeoutMs,
    maxBytes: config.maxResponseBytes,
    maxRedirects: config.maxRedirects,
    allowedPorts: config.allowedPorts,
    method,
    headers: req.headers,
    body: bodyBuf,
    cookieJar: session.cookieJar,
  });

  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(upstream.headers)) {
    const lower = k.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    safeHeaders[lower] = v;
  }

  logger.info('browser_proxy.api.ok', {
    method,
    statusCode: upstream.statusCode,
    bytes: upstream.body.length,
  });

  return {
    status: upstream.statusCode,
    finalUrl: upstream.finalUrl,
    headers: safeHeaders,
    bodyBase64: upstream.body.toString('base64'),
  };
}
