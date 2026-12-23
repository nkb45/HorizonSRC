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
    const rewrittenCss = rewriteCssUrls(
      upstream.body.toString('utf8'),
      upstream.finalUrl,
      (assetUrl) => {
        const enc = encryptUrl(aesKey, assetUrl, req.sessionId);
        return `/proxy/asset?sid=${encodeURIComponent(req.sessionId)}&u=${encodeURIComponent(enc)}`;
      }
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
  encryptedToken: string
): Promise<AssetProxyResult> {
  const { aesKey, targetUrl } = decryptAndValidateSessionUrl(sessionId, encryptedToken);

  const upstream = await fetchWithSsrfGuard(targetUrl, {
    timeoutMs: config.proxyTimeoutMs,
    maxBytes: config.maxAssetBytes,
    maxRedirects: config.maxRedirects,
    allowedPorts: config.allowedPorts,
  });

  const mime = upstream.contentType.split(';')[0].trim().toLowerCase();

  if (mime === 'text/css') {
    const rewrittenCss = rewriteCssUrls(
      upstream.body.toString('utf8'),
      upstream.finalUrl,
      (assetUrl) => {
        const enc = encryptUrl(aesKey, assetUrl, sessionId);
        return `/proxy/asset?sid=${encodeURIComponent(sessionId)}&u=${encodeURIComponent(enc)}`;
      }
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

  // Prevent active HTML/XHTML documents from masquerading as raw assets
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
