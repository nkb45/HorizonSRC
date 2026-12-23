import * as cheerio from 'cheerio';
import { config } from '../config.ts';
import { decryptUrl, encryptUrl } from '../crypto/aesGcm.ts';
import { keyExchangeManager } from '../crypto/keyExchange.ts';
import type { HistoryRepository } from '../db/historyRepo.ts';
import { fetchWithSsrfGuard } from '../security/ssrfFetcher.ts';
import { validateTargetUrl } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';
import { rewriteCssUrls } from './cssRewriter.ts';
import { rewriteHtmlDocument } from './htmlRewriter.ts';
import { isCacheablePublicAsset, staticAssetCache } from './staticCache.ts';

export class ProxyAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyAuthError';
  }
}

export interface PageProxyRequest {
  sessionId: string;
  encryptedToken: string;
  tabId: string;
  extraQuery?: Record<string, string | string[] | undefined>;
  historyRepo: HistoryRepository;
}

export type PageProxyResult =
  | {
      kind: 'html';
      statusCode: number;
      html: string;
      title: string;
      finalUrl: string;
    }
  | {
      kind: 'css';
      statusCode: number;
      css: string;
      contentType: string;
    }
  | {
      kind: 'binary';
      statusCode: number;
      body: Buffer;
      contentType: string;
    };

export interface AssetProxyResult {
  statusCode: number;
  body: Buffer;
  contentType: string;
  cacheControl?: string;
  etag?: string;
  lastModified?: string;
}

function decryptAndValidateSessionUrl(sessionId: string, encryptedToken: string): {
  aesKey: Buffer;
  targetUrl: string;
} {
  const session = keyExchangeManager.getSession(sessionId);
  if (!session) {
    throw new ProxyAuthError('Session expired or invalid. Please refresh key exchange.');
  }

  let decrypted: string;
  try {
    decrypted = decryptUrl(session.aesKey, encryptedToken, sessionId);
  } catch {
    throw new ProxyAuthError('Encrypted URL verification failed.');
  }

  // Validate immediately before network layer
  const validated = validateTargetUrl(decrypted, config.allowedPorts);
  return {
    aesKey: session.aesKey,
    targetUrl: validated.toString(),
  };
}

function createMemoizedProxyAssetUrlBuilder(
  aesKey: Buffer,
  sessionId: string
): (assetUrl: string) => string {
  const memo = new Map<string, string>();
  const prefix = `/proxy/asset?sid=${encodeURIComponent(sessionId)}&u=`;
  return (assetUrl: string): string => {
    let out = memo.get(assetUrl);
    if (out === undefined) {
      const enc = encryptUrl(aesKey, assetUrl, sessionId);
      out = `${prefix}${encodeURIComponent(enc)}`;
      if (memo.size < 2000) memo.set(assetUrl, out);
    }
    return out;
  };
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

export async function handlePageProxy(req: PageProxyRequest): Promise<PageProxyResult> {
  const { aesKey, targetUrl } = decryptAndValidateSessionUrl(req.sessionId, req.encryptedToken);

  const urlObj = new URL(targetUrl);
  if (req.extraQuery) {
    for (const [k, v] of Object.entries(req.extraQuery)) {
      if (k === 'sid' || k === 'u' || k === 'tab' || k === 'r') continue;
      if (typeof v === 'string') {
        urlObj.searchParams.append(k, v);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          urlObj.searchParams.append(k, item);
        }
      }
    }
  }

  const finalTargetInput = urlObj.toString();
  validateTargetUrl(finalTargetInput, config.allowedPorts);

  const upstream = await fetchWithSsrfGuard(finalTargetInput, {
    timeoutMs: config.proxyTimeoutMs,
    maxBytes: config.maxResponseBytes,
    maxRedirects: config.maxRedirects,
    allowedPorts: config.allowedPorts,
  });

  const mime = upstream.contentType.split(';')[0].trim().toLowerCase();

  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    const rawHtml = upstream.body.toString('utf8');
    const rewritten = rewriteHtmlDocument(rawHtml, {
      baseUrl: upstream.finalUrl,
      sessionId: req.sessionId,
      tabId: req.tabId,
      encryptTargetUrl: (nextUrl) => encryptUrl(aesKey, nextUrl, req.sessionId),
    });

    req.historyRepo.recordVisit(
      req.tabId || 'default',
      rewritten.title,
      upstream.finalUrl,
      upstream.statusCode
    );

    logger.info('proxy.page.ok', { statusCode: upstream.statusCode, bytes: upstream.body.length });

    return {
      kind: 'html',
      statusCode: upstream.statusCode,
      html: rewritten.html,
      title: rewritten.title,
      finalUrl: upstream.finalUrl,
    };
  }

  if (mime === 'text/css') {
    const buildAssetUrl = createMemoizedProxyAssetUrlBuilder(aesKey, req.sessionId);
    const rewrittenCss = rewriteCssUrls(
      upstream.body.toString('utf8'),
      upstream.finalUrl,
      buildAssetUrl
    );
    return {
      kind: 'css',
      statusCode: upstream.statusCode,
      css: rewrittenCss,
      contentType: upstream.contentType,
    };
  }

  req.historyRepo.recordVisit(
    req.tabId || 'default',
    upstream.finalUrl,
    upstream.finalUrl,
    upstream.statusCode
  );

  const safeBody = mime === 'image/svg+xml' ? sanitizeSvgBuffer(upstream.body) : upstream.body;
  return {
    kind: 'binary',
    statusCode: upstream.statusCode,
    body: safeBody,
    contentType: upstream.contentType,
  };
}

export async function handleAssetProxy(
  sessionId: string,
  encryptedToken: string,
  ifNoneMatch?: string
): Promise<AssetProxyResult> {
  const { aesKey, targetUrl } = decryptAndValidateSessionUrl(sessionId, encryptedToken);

  const cachedBin = staticAssetCache.get(`bin:${targetUrl}`) ?? staticAssetCache.get(`svg:${targetUrl}`) ?? staticAssetCache.get(targetUrl);
  if (cachedBin) {
    if (ifNoneMatch && cachedBin.etag && ifNoneMatch === cachedBin.etag) {
      return {
        statusCode: 304,
        body: Buffer.alloc(0),
        contentType: cachedBin.contentType,
        cacheControl: 'private, max-age=120',
        etag: cachedBin.etag,
        lastModified: cachedBin.lastModified,
      };
    }
    return {
      statusCode: cachedBin.statusCode,
      body: cachedBin.body,
      contentType: cachedBin.contentType,
      cacheControl: 'private, max-age=120',
      etag: cachedBin.etag,
      lastModified: cachedBin.lastModified,
    };
  }

  const cachedCss = staticAssetCache.get(`raw-css:${targetUrl}`);
  if (cachedCss) {
    const buildAssetUrl = createMemoizedProxyAssetUrlBuilder(aesKey, sessionId);
    const rewrittenCss = rewriteCssUrls(
      cachedCss.body.toString('utf8'),
      cachedCss.finalUrl || targetUrl,
      buildAssetUrl
    );
    return {
      statusCode: cachedCss.statusCode,
      body: Buffer.from(rewrittenCss, 'utf8'),
      contentType: 'text/css; charset=utf-8',
      cacheControl: 'private, max-age=120',
      etag: cachedCss.etag,
      lastModified: cachedCss.lastModified,
    };
  }

  const upstream = await fetchWithSsrfGuard(targetUrl, {
    timeoutMs: config.proxyTimeoutMs,
    maxBytes: config.maxAssetBytes,
    maxRedirects: config.maxRedirects,
    allowedPorts: config.allowedPorts,
  });

  const mime = upstream.contentType.split(';')[0].trim().toLowerCase();

  // Prevent active HTML/XHTML documents from masquerading as raw assets
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return {
      statusCode: 415,
      body: Buffer.from('Blocked HTML content on asset endpoint', 'utf8'),
      contentType: 'text/plain; charset=utf-8',
    };
  }

  const cacheInfo = isCacheablePublicAsset({
    statusCode: upstream.statusCode,
    contentType: upstream.contentType,
    headers: upstream.headers,
    hadRequestCookies: false,
    hadAuthorization: false,
  });

  if (mime === 'text/css') {
    if (cacheInfo.cacheable) {
      staticAssetCache.set(
        `raw-css:${targetUrl}`,
        {
          statusCode: upstream.statusCode,
          contentType: 'text/css; charset=utf-8',
          body: upstream.body,
          finalUrl: upstream.finalUrl,
          etag: upstream.headers['etag'],
          lastModified: upstream.headers['last-modified'],
        },
        cacheInfo.ttlMs
      );
    }
    const buildAssetUrl = createMemoizedProxyAssetUrlBuilder(aesKey, sessionId);
    const rewrittenCss = rewriteCssUrls(
      upstream.body.toString('utf8'),
      upstream.finalUrl,
      buildAssetUrl
    );
    return {
      statusCode: upstream.statusCode,
      body: Buffer.from(rewrittenCss, 'utf8'),
      contentType: 'text/css; charset=utf-8',
      cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
      etag: upstream.headers['etag'],
      lastModified: upstream.headers['last-modified'],
    };
  }

  if (mime === 'image/svg+xml') {
    const safeSvg = sanitizeSvgBuffer(upstream.body);
    if (cacheInfo.cacheable) {
      staticAssetCache.set(
        `svg:${targetUrl}`,
        {
          statusCode: upstream.statusCode,
          contentType: 'image/svg+xml; charset=utf-8',
          body: safeSvg,
          etag: upstream.headers['etag'],
          lastModified: upstream.headers['last-modified'],
        },
        cacheInfo.ttlMs
      );
    }
    return {
      statusCode: upstream.statusCode,
      body: safeSvg,
      contentType: 'image/svg+xml; charset=utf-8',
      cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
      etag: upstream.headers['etag'],
      lastModified: upstream.headers['last-modified'],
    };
  }

  if (cacheInfo.cacheable) {
    staticAssetCache.set(
      `bin:${targetUrl}`,
      {
        statusCode: upstream.statusCode,
        contentType: upstream.contentType,
        body: upstream.body,
        etag: upstream.headers['etag'],
        lastModified: upstream.headers['last-modified'],
      },
      cacheInfo.ttlMs
    );
  }

  return {
    statusCode: upstream.statusCode,
    body: upstream.body,
    contentType: upstream.contentType,
    cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
    etag: upstream.headers['etag'],
    lastModified: upstream.headers['last-modified'],
  };
}
