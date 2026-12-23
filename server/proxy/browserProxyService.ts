import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import * as cheerio from 'cheerio';
import { config } from '../config.ts';
import {
  type AllowedHttpMethod,
  ConcurrencyLimitError,
  fetchStreamWithSsrfGuard,
  fetchWithSsrfGuard,
  ResponseTooLargeError,
} from '../security/ssrfFetcher.ts';
import { validateTargetUrl } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';
import { proxyDiagnostics } from '../utils/proxyDiagnostics.ts';
import { rewriteBrowserHtmlDocument } from './browserHtmlRewriter.ts';
import { type BrowserSession, browserSessionStore } from './browserSessionStore.ts';
import { rewriteCssUrls } from './cssRewriter.ts';
import { rewriteJavaScriptAst } from './jsRewriter.ts';
import {
  isCacheablePublicAsset,
  STATIC_CACHE_MAX_ENTRY_BYTES,
  staticAssetCache,
} from './staticCache.ts';

export class BrowserProxyAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserProxyAuthError';
  }
}

export type BrowserPageResult =
  | { kind: 'html'; statusCode: number; html: string; title: string; finalUrl: string }
  | { kind: 'css'; statusCode: number; css: string; contentType: string }
  | {
      kind: 'binary';
      statusCode: number;
      body: Buffer;
      contentType: string;
      contentDisposition?: string;
    };

export interface BrowserAssetResult {
  statusCode: number;
  body: Buffer;
  contentType: string;
  cacheControl?: string;
  etag?: string;
  lastModified?: string;
}

export type BrowserAssetStreamResult =
  | {
      kind: 'buffered';
      statusCode: number;
      body: Buffer;
      contentType: string;
      cacheControl?: string;
      etag?: string;
      lastModified?: string;
      cacheHit?: boolean;
    }
  | {
      kind: 'stream';
      statusCode: number;
      stream: NodeJS.ReadableStream;
      contentType: string;
      headers: Record<string, string>;
      cacheControl?: string;
      decompressed: boolean;
      abort: () => void;
    };

export interface BrowserApiRequest {
  sessionId: string;
  targetUrl: string;
  method: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

export interface BrowserApiResult {
  status: number;
  statusText: string;
  finalUrl: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

export interface BrowserApiStreamRequest {
  sessionId: string;
  targetUrl: string;
  method: string;
  headers?: Record<string, string>;
  body?: Buffer;
  signal?: AbortSignal;
}

export interface BrowserApiStreamResult {
  status: number;
  statusText: string;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  stream: NodeJS.ReadableStream;
  decompressed: boolean;
  abort: () => void;
}

export interface BrowserDownloadStreamResult {
  statusCode: number;
  contentType: string;
  contentDisposition: string;
  contentLength?: string;
  stream: NodeJS.ReadableStream;
  abort: () => void;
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
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
]);

const JS_MIME_TYPES = new Set([
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/ecmascript',
  'application/ecmascript',
]);

let activeHttpCount = 0;
let activeSseTotal = 0;
const activeSseBySession = new Map<string, number>();

function acquireHttpSlot(): () => void {
  if (activeHttpCount >= config.maxConcurrentRequests) {
    throw new ConcurrencyLimitError('Server is busy handling too many concurrent requests.');
  }
  activeHttpCount += 1;
  proxyDiagnostics.incHttp();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeHttpCount = Math.max(0, activeHttpCount - 1);
    proxyDiagnostics.decHttp();
  };
}

function acquireSseSlot(sessionId: string): () => void {
  const perSession = activeSseBySession.get(sessionId) ?? 0;
  if (activeSseTotal >= config.maxSseConnections) {
    throw new ConcurrencyLimitError('Maximum concurrent EventSource connections reached.');
  }
  if (perSession >= config.maxSsePerSession) {
    throw new ConcurrencyLimitError('Maximum EventSource connections for this session reached.');
  }
  activeSseTotal += 1;
  activeSseBySession.set(sessionId, perSession + 1);
  proxyDiagnostics.incSse();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSseTotal = Math.max(0, activeSseTotal - 1);
    const cur = activeSseBySession.get(sessionId) ?? 1;
    if (cur <= 1) activeSseBySession.delete(sessionId);
    else activeSseBySession.set(sessionId, cur - 1);
    proxyDiagnostics.decSse();
  };
}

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

const MAX_SESSION_REWRITTEN_JS_ENTRIES = 32;
const sessionRewrittenJsCache = new WeakMap<
  BrowserSession,
  Map<string, { body: Buffer; contentHash: string }>
>();

function getSessionRewrittenJs(
  session: BrowserSession,
  targetUrl: string,
  contentHash: string
): Buffer | null {
  const map = sessionRewrittenJsCache.get(session);
  if (!map) return null;
  const hit = map.get(targetUrl);
  if (!hit || hit.contentHash !== contentHash) return null;
  map.delete(targetUrl);
  map.set(targetUrl, hit);
  return hit.body;
}

function setSessionRewrittenJs(
  session: BrowserSession,
  targetUrl: string,
  contentHash: string,
  body: Buffer
): void {
  let map = sessionRewrittenJsCache.get(session);
  if (!map) {
    map = new Map();
    sessionRewrittenJsCache.set(session, map);
  }
  if (map.has(targetUrl)) map.delete(targetUrl);
  if (map.size >= MAX_SESSION_REWRITTEN_JS_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(targetUrl, { body, contentHash });
}

// Fast-path check before invoking cheerio XML parser on SVG assets.
// Includes numeric/named entity marker `&#` so obfuscated payloads still go through full XML sanitization.
const POTENTIALLY_UNSAFE_SVG_RE = /<\s*(?:script|foreignObject)\b|\bon[a-z]+\s*=|javascript\s*:|&#/i;

function sanitizeSvgBuffer(rawSvg: Buffer): Buffer {
  const text = rawSvg.toString('utf8');
  if (!POTENTIALLY_UNSAFE_SVG_RE.test(text)) {
    return rawSvg;
  }
  const $ = cheerio.load(text, { xmlMode: true });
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

function sanitizeDownloadFilename(rawName: string): string {
  const stripped = rawName
    .replace(/[\r\n\0\/\\"]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_')
    .trim();
  return stripped.slice(0, 120) || 'download';
}

function buildSafeContentDisposition(
  upstreamHeader: string | undefined,
  finalUrl: string
): string {
  if (upstreamHeader) {
    const utf8Match = upstreamHeader.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (utf8Match) {
      try {
        const decoded = decodeURIComponent(utf8Match[1].trim());
        const asciiFallback = sanitizeDownloadFilename(decoded);
        return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(decoded)}`;
      } catch {
        // fall through
      }
    }
    const plainMatch = upstreamHeader.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plainMatch) {
      const safe = sanitizeDownloadFilename(plainMatch[1]);
      return `attachment; filename="${safe}"`;
    }
  }
  try {
    const urlPath = new URL(finalUrl).pathname;
    const base = urlPath.split('/').filter(Boolean).pop() || 'download';
    return `attachment; filename="${sanitizeDownloadFilename(decodeURIComponent(base))}"`;
  } catch {
    return 'attachment; filename="download"';
  }
}

function rewriteAssetUrl(session: BrowserSession, assetUrl: string): string {
  const enc = browserSessionStore.encryptUrlForSession(session, assetUrl);
  return `/browser/asset?bsid=${encodeURIComponent(session.sessionId)}&u=${encodeURIComponent(enc)}`;
}

function createMemoizedAssetUrlBuilder(session: BrowserSession): (assetUrl: string) => string {
  const memo = new Map<string, string>();
  const prefix = `/browser/asset?bsid=${encodeURIComponent(session.sessionId)}&u=`;
  return (assetUrl: string): string => {
    let out = memo.get(assetUrl);
    if (out === undefined) {
      const enc = browserSessionStore.encryptUrlForSession(session, assetUrl);
      out = `${prefix}${encodeURIComponent(enc)}`;
      if (memo.size < 2000) memo.set(assetUrl, out);
    }
    return out;
  };
}

function filterSafeResponseHeaders(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    out[lower] = v;
  }
  return out;
}

function readStreamWithLimit(
  stream: NodeJS.ReadableStream,
  maxBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        reject(new ResponseTooLargeError(`Buffered rewrite target exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Buffers a stream up to softMaxBytes for optional rewriting (e.g. JS AST).
 * If the stream exceeds softMaxBytes (common with gzipped or chunked JS bundles),
 * returns a seamless PassThrough stream containing the already-read prefix plus
 * the remaining live stream so the response succeeds instead of throwing 502.
 */
function readStreamWithSoftLimit(
  stream: NodeJS.ReadableStream,
  softMaxBytes: number
): Promise<
  | { exceeded: false; buffer: Buffer }
  | { exceeded: true; combinedStream: PassThrough }
> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      if (total > softMaxBytes) {
        settled = true;
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
        stream.removeListener('error', onError);
        const combined = new PassThrough();
        for (const c of chunks) combined.write(c);
        stream.on('error', (err) => {
          if (!combined.destroyed) combined.destroy(err);
        });
        stream.pipe(combined);
        resolve({ exceeded: true, combinedStream: combined });
      }
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
      resolve({ exceeded: false, buffer: Buffer.concat(chunks) });
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      reject(err);
    };

    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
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
  signal?: AbortSignal;
}): Promise<BrowserPageResult> {
  const startedAt = Date.now();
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
  const method = params.method ?? 'GET';
  const releaseSlot = acquireHttpSlot();

  try {
    const upstream = await fetchWithSsrfGuard(finalTarget, {
      timeoutMs: config.proxyTimeoutMs,
      maxBytes: config.maxResponseBytes,
      maxRedirects: config.maxRedirects,
      allowedPorts: config.allowedPorts,
      method,
      headers: params.requestHeaders,
      body: params.requestBody,
      cookieJar: session.cookieJar,
      signal: params.signal,
    });

    const mime = upstream.contentType.split(';')[0].trim().toLowerCase();
    const disp = upstream.headers['content-disposition'];
    const isAttachment = Boolean(disp && /^\s*attachment/i.test(disp));

    if (!isAttachment && (mime === 'text/html' || mime === 'application/xhtml+xml')) {
      const rewritten = rewriteBrowserHtmlDocument(upstream.body.toString('utf8'), {
        baseUrl: upstream.finalUrl,
        sessionId: session.sessionId,
        tabId: params.tabId,
        proxyOrigin: params.proxyOrigin,
        encryptTargetUrl: (nextUrl) => browserSessionStore.encryptUrlForSession(session, nextUrl),
      });

      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: method === 'POST' ? 'form' : 'page',
        method,
        originalUrl: upstream.finalUrl,
        proxiedUrl: '/browser/page',
        statusCode: upstream.statusCode,
        contentType: upstream.contentType,
        durationMs: Date.now() - startedAt,
        bytes: upstream.body.length,
        streamed: false,
        ok: upstream.statusCode < 400,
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

    if (!isAttachment && mime === 'text/css') {
      const buildAssetUrl = createMemoizedAssetUrlBuilder(session);
      const css = rewriteCssUrls(upstream.body.toString('utf8'), upstream.finalUrl, buildAssetUrl);
      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: 'page',
        method,
        originalUrl: upstream.finalUrl,
        proxiedUrl: '/browser/page',
        statusCode: upstream.statusCode,
        contentType: upstream.contentType,
        durationMs: Date.now() - startedAt,
        bytes: upstream.body.length,
        streamed: false,
        ok: upstream.statusCode < 400,
      });
      return {
        kind: 'css',
        statusCode: upstream.statusCode,
        css,
        contentType: upstream.contentType,
      };
    }

    const safeBody = mime === 'image/svg+xml' ? sanitizeSvgBuffer(upstream.body) : upstream.body;
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: isAttachment ? 'download' : 'page',
      method,
      originalUrl: upstream.finalUrl,
      proxiedUrl: '/browser/page',
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      durationMs: Date.now() - startedAt,
      bytes: safeBody.length,
      streamed: false,
      ok: upstream.statusCode < 400,
    });

    return {
      kind: 'binary',
      statusCode: upstream.statusCode,
      body: safeBody,
      contentType: upstream.contentType,
      ...(isAttachment
        ? { contentDisposition: buildSafeContentDisposition(disp, upstream.finalUrl) }
        : {}),
    };
  } catch (err) {
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: method === 'POST' ? 'form' : 'page',
      method,
      originalUrl: finalTarget,
      proxiedUrl: '/browser/page',
      statusCode: 0,
      durationMs: Date.now() - startedAt,
      ok: false,
      errorType: err instanceof Error ? err.name : 'Error',
    });
    throw err;
  } finally {
    releaseSlot();
  }
}

/**
 * Legacy buffered asset handler kept for backward compatibility.
 */
export async function handleBrowserAssetRequest(
  sessionId: string,
  encryptedToken: string
): Promise<BrowserAssetResult> {
  const result = await handleBrowserAssetStreamRequest({ sessionId, encryptedToken });
  if (result.kind === 'buffered') {
    return {
      statusCode: result.statusCode,
      body: result.body,
      contentType: result.contentType,
      cacheControl: result.cacheControl,
      etag: result.etag,
      lastModified: result.lastModified,
    };
  }
  const body = await readStreamWithLimit(result.stream, config.maxAssetBytes);
  return {
    statusCode: result.statusCode,
    body,
    contentType: result.contentType,
  };
}

/**
 * Streaming-first asset handler:
 * - Serves safe public cached static assets (SVG, raw CSS, raw JS, images/fonts) when eligible (no cookies/auth)
 * - Buffers only text/css, image/svg+xml, and small JS files requiring rewriting
 * - Streams images (WebP/AVIF/PNG/JPEG), fonts, video/audio (Range-aware), and binaries directly
 */
export async function handleBrowserAssetStreamRequest(params: {
  sessionId: string;
  encryptedToken: string;
  rangeHeader?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
  signal?: AbortSignal;
}): Promise<BrowserAssetStreamResult> {
  const session = requireSession(params.sessionId);
  const targetUrl = decryptTarget(session, params.encryptedToken);
  return executeBrowserAssetStream(session, targetUrl, params);
}

export async function handleBrowserAssetStreamByTargetUrl(params: {
  sessionId: string;
  targetUrl: string;
  rangeHeader?: string;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
  signal?: AbortSignal;
}): Promise<BrowserAssetStreamResult> {
  const session = requireSession(params.sessionId);
  const validated = validateTargetUrl(params.targetUrl, config.allowedPorts).toString();
  return executeBrowserAssetStream(session, validated, params);
}

async function executeBrowserAssetStream(
  session: BrowserSession,
  targetUrl: string,
  params: {
    rangeHeader?: string;
    ifNoneMatch?: string;
    ifModifiedSince?: string;
    signal?: AbortSignal;
  }
): Promise<BrowserAssetStreamResult> {
  const startedAt = Date.now();
  const parsedTarget = new URL(targetUrl);
  const cookieHeader = session.cookieJar.getCookieHeader(parsedTarget);

  // Check safe public static caches when no session cookies and no Range header
  if (!cookieHeader && !params.rangeHeader) {
    const cachedBin = staticAssetCache.get(`bin:${targetUrl}`) ?? staticAssetCache.get(`svg:${targetUrl}`) ?? staticAssetCache.get(targetUrl);
    if (cachedBin) {
      proxyDiagnostics.recordCacheHit();
      if (params.ifNoneMatch && cachedBin.etag && params.ifNoneMatch === cachedBin.etag) {
        proxyDiagnostics.record({
          sessionId: session.sessionId,
          kind: 'asset',
          method: 'GET',
          originalUrl: targetUrl,
          proxiedUrl: '/browser/asset',
          statusCode: 304,
          contentType: cachedBin.contentType,
          durationMs: Date.now() - startedAt,
          bytes: 0,
          streamed: false,
          ok: true,
        });
        return {
          kind: 'buffered',
          statusCode: 304,
          body: Buffer.alloc(0),
          contentType: cachedBin.contentType,
          cacheControl: 'private, max-age=120',
          etag: cachedBin.etag,
          lastModified: cachedBin.lastModified,
          cacheHit: true,
        };
      }
      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: 'asset',
        method: 'GET',
        originalUrl: targetUrl,
        proxiedUrl: '/browser/asset',
        statusCode: cachedBin.statusCode,
        contentType: cachedBin.contentType,
        durationMs: Date.now() - startedAt,
        bytes: cachedBin.body.length,
        streamed: false,
        ok: true,
      });
      return {
        kind: 'buffered',
        statusCode: cachedBin.statusCode,
        body: cachedBin.body,
        contentType: cachedBin.contentType,
        cacheControl: 'private, max-age=120',
        etag: cachedBin.etag,
        lastModified: cachedBin.lastModified,
        cacheHit: true,
      };
    }

    const cachedCss = staticAssetCache.get(`raw-css:${targetUrl}`);
    if (cachedCss) {
      proxyDiagnostics.recordCacheHit();
      const buildAssetUrl = createMemoizedAssetUrlBuilder(session);
      const rewrittenCss = rewriteCssUrls(
        cachedCss.body.toString('utf8'),
        cachedCss.finalUrl || targetUrl,
        buildAssetUrl
      );
      const body = Buffer.from(rewrittenCss, 'utf8');
      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: 'asset',
        method: 'GET',
        originalUrl: targetUrl,
        proxiedUrl: '/browser/asset',
        statusCode: cachedCss.statusCode,
        contentType: 'text/css',
        durationMs: Date.now() - startedAt,
        bytes: body.length,
        streamed: false,
        ok: true,
      });
      return {
        kind: 'buffered',
        statusCode: cachedCss.statusCode,
        body,
        contentType: 'text/css; charset=utf-8',
        cacheControl: 'private, max-age=120',
        etag: cachedCss.etag,
        lastModified: cachedCss.lastModified,
        cacheHit: true,
      };
    }

    const cachedJs = staticAssetCache.get(`raw-js:${targetUrl}`);
    if (cachedJs) {
      proxyDiagnostics.recordCacheHit();
      const contentHash =
        cachedJs.contentHash ||
        crypto.createHash('sha256').update(cachedJs.body).digest('base64url');
      let body = getSessionRewrittenJs(session, targetUrl, contentHash);
      if (!body) {
        const buildAssetUrl = createMemoizedAssetUrlBuilder(session);
        const rewritten = rewriteJavaScriptAst(cachedJs.body.toString('utf8'), {
          baseUrl: cachedJs.finalUrl || targetUrl,
          buildAssetUrl,
          maxBytes: config.jsRewriteMaxBytes,
          mode: 'auto',
          cacheKey: contentHash,
        });
        body = rewritten.modified ? Buffer.from(rewritten.code, 'utf8') : cachedJs.body;
        setSessionRewrittenJs(session, targetUrl, contentHash, body);
      }
      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: 'asset',
        method: 'GET',
        originalUrl: targetUrl,
        proxiedUrl: '/browser/asset',
        statusCode: cachedJs.statusCode,
        contentType: cachedJs.contentType,
        durationMs: Date.now() - startedAt,
        bytes: body.length,
        streamed: false,
        ok: true,
      });
      return {
        kind: 'buffered',
        statusCode: cachedJs.statusCode,
        body,
        contentType: cachedJs.contentType,
        cacheControl: 'private, max-age=120',
        etag: cachedJs.etag,
        lastModified: cachedJs.lastModified,
        cacheHit: true,
      };
    }
  }

  const reqHeaders: Record<string, string> = {};
  if (params.rangeHeader) reqHeaders['Range'] = params.rangeHeader;
  if (params.ifNoneMatch) reqHeaders['If-None-Match'] = params.ifNoneMatch;
  if (params.ifModifiedSince) reqHeaders['If-Modified-Since'] = params.ifModifiedSince;

  const releaseSlot = acquireHttpSlot();
  let slotReleased = false;
  const releaseOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseSlot();
  };

  try {
    const upstream = await fetchStreamWithSsrfGuard(targetUrl, {
      timeoutMs: config.proxyTimeoutMs,
      maxBytes: params.rangeHeader ? config.streamMaxBytes : config.maxAssetBytes,
      maxRedirects: config.maxRedirects,
      allowedPorts: config.allowedPorts,
      headers: reqHeaders,
      cookieJar: session.cookieJar,
      signal: params.signal,
    });

    const mime = upstream.contentType.split(';')[0].trim().toLowerCase();

    if (mime === 'text/html' || mime === 'application/xhtml+xml') {
      upstream.abort();
      releaseOnce();
      return {
        kind: 'buffered',
        statusCode: 415,
        body: Buffer.from('Blocked HTML content on asset endpoint', 'utf8'),
        contentType: 'text/plain; charset=utf-8',
      };
    }

    const declaredLength = Number.parseInt(upstream.headers['content-length'] || '0', 10) || 0;
    const isEmptyStatus =
      upstream.statusCode === 204 || upstream.statusCode === 205 || upstream.statusCode === 304;

    if (isEmptyStatus) {
      releaseOnce();
      return {
        kind: 'buffered',
        statusCode: upstream.statusCode,
        body: Buffer.alloc(0),
        contentType: upstream.contentType,
        etag: upstream.headers['etag'],
        lastModified: upstream.headers['last-modified'],
      };
    }

    const cacheInfo = isCacheablePublicAsset({
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      headers: upstream.headers,
      hadRequestCookies: Boolean(cookieHeader),
      hadAuthorization: false,
    });

    // Rewrite CSS
    if (mime === 'text/css') {
      try {
        const rawBuf = await readStreamWithLimit(upstream.stream, config.maxAssetBytes);
        if (cacheInfo.cacheable) {
          staticAssetCache.set(
            `raw-css:${targetUrl}`,
            {
              statusCode: upstream.statusCode,
              contentType: 'text/css; charset=utf-8',
              body: rawBuf,
              finalUrl: upstream.finalUrl,
              etag: upstream.headers['etag'],
              lastModified: upstream.headers['last-modified'],
            },
            cacheInfo.ttlMs
          );
        }
        const buildAssetUrl = createMemoizedAssetUrlBuilder(session);
        const rewrittenCss = rewriteCssUrls(
          rawBuf.toString('utf8'),
          upstream.finalUrl,
          buildAssetUrl
        );
        const body = Buffer.from(rewrittenCss, 'utf8');
        proxyDiagnostics.record({
          sessionId: session.sessionId,
          kind: 'asset',
          method: 'GET',
          originalUrl: upstream.finalUrl,
          proxiedUrl: '/browser/asset',
          statusCode: upstream.statusCode,
          contentType: 'text/css',
          durationMs: Date.now() - startedAt,
          bytes: body.length,
          streamed: false,
          ok: upstream.statusCode < 400,
        });
        return {
          kind: 'buffered',
          statusCode: upstream.statusCode,
          body,
          contentType: 'text/css; charset=utf-8',
          cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
          etag: upstream.headers['etag'],
          lastModified: upstream.headers['last-modified'],
        };
      } catch (err) {
        upstream.abort();
        throw err;
      } finally {
        releaseOnce();
      }
    }

    // Sanitize SVG XML
    if (mime === 'image/svg+xml') {
      try {
        const rawBuf = await readStreamWithLimit(upstream.stream, config.maxAssetBytes);
        const body = sanitizeSvgBuffer(rawBuf);
        if (cacheInfo.cacheable) {
          staticAssetCache.set(
            `svg:${targetUrl}`,
            {
              statusCode: upstream.statusCode,
              contentType: 'image/svg+xml; charset=utf-8',
              body,
              etag: upstream.headers['etag'],
              lastModified: upstream.headers['last-modified'],
            },
            cacheInfo.ttlMs
          );
        }
        proxyDiagnostics.record({
          sessionId: session.sessionId,
          kind: 'asset',
          method: 'GET',
          originalUrl: upstream.finalUrl,
          proxiedUrl: '/browser/asset',
          statusCode: upstream.statusCode,
          contentType: 'image/svg+xml',
          durationMs: Date.now() - startedAt,
          bytes: body.length,
          streamed: false,
          ok: upstream.statusCode < 400,
        });
        return {
          kind: 'buffered',
          statusCode: upstream.statusCode,
          body,
          contentType: 'image/svg+xml; charset=utf-8',
          cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
          etag: upstream.headers['etag'],
          lastModified: upstream.headers['last-modified'],
        };
      } catch (err) {
        upstream.abort();
        throw err;
      } finally {
        releaseOnce();
      }
    }

    // AST-rewrite JavaScript files under jsRewriteMaxBytes; seamlessly stream larger bundles
    if (JS_MIME_TYPES.has(mime) && declaredLength <= config.jsRewriteMaxBytes) {
      let readRes: Awaited<ReturnType<typeof readStreamWithSoftLimit>>;
      try {
        readRes = await readStreamWithSoftLimit(upstream.stream, config.jsRewriteMaxBytes);
      } catch (err) {
        upstream.abort();
        throw err;
      }
      if (!readRes.exceeded) {
        try {
          const contentHash = crypto
            .createHash('sha256')
            .update(readRes.buffer)
            .digest('base64url');
          if (cacheInfo.cacheable) {
            staticAssetCache.set(
              `raw-js:${targetUrl}`,
              {
                statusCode: upstream.statusCode,
                contentType: upstream.contentType,
                body: readRes.buffer,
                contentHash,
                finalUrl: upstream.finalUrl,
                etag: upstream.headers['etag'],
                lastModified: upstream.headers['last-modified'],
              },
              cacheInfo.ttlMs
            );
          }
          const buildAssetUrl = createMemoizedAssetUrlBuilder(session);
          const rewritten = rewriteJavaScriptAst(readRes.buffer.toString('utf8'), {
            baseUrl: upstream.finalUrl,
            buildAssetUrl,
            maxBytes: config.jsRewriteMaxBytes,
            mode: 'auto',
            cacheKey: contentHash,
          });
          const body = rewritten.modified ? Buffer.from(rewritten.code, 'utf8') : readRes.buffer;
          if (cacheInfo.cacheable) {
            setSessionRewrittenJs(session, targetUrl, contentHash, body);
          }
          proxyDiagnostics.record({
            sessionId: session.sessionId,
            kind: 'asset',
            method: 'GET',
            originalUrl: upstream.finalUrl,
            proxiedUrl: '/browser/asset',
            statusCode: upstream.statusCode,
            contentType: mime,
            durationMs: Date.now() - startedAt,
            bytes: body.length,
            streamed: false,
            ok: upstream.statusCode < 400,
          });
          return {
            kind: 'buffered',
            statusCode: upstream.statusCode,
            body,
            contentType: upstream.contentType,
            cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
            etag: upstream.headers['etag'],
            lastModified: upstream.headers['last-modified'],
          };
        } catch (err) {
          upstream.abort();
          throw err;
        } finally {
          releaseOnce();
        }
      }

      // Soft limit exceeded (e.g. gzipped or chunked JS > 1.5MB): stream unmodified bytes
      proxyDiagnostics.incStream();
      let streamClosed = false;
      const finishLargeJs = () => {
        if (streamClosed) return;
        streamClosed = true;
        proxyDiagnostics.decStream();
        releaseOnce();
      };
      readRes.combinedStream.once('end', finishLargeJs);
      readRes.combinedStream.once('close', finishLargeJs);
      readRes.combinedStream.once('error', finishLargeJs);
      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: 'asset',
        method: 'GET',
        originalUrl: upstream.finalUrl,
        proxiedUrl: '/browser/asset',
        statusCode: upstream.statusCode,
        contentType: mime,
        durationMs: Date.now() - startedAt,
        bytes: declaredLength,
        streamed: true,
        ok: upstream.statusCode < 400,
      });
      return {
        kind: 'stream',
        statusCode: upstream.statusCode,
        stream: readRes.combinedStream,
        contentType: upstream.contentType,
        headers: filterSafeResponseHeaders(upstream.headers),
        cacheControl: cacheInfo.cacheable ? 'private, max-age=120' : undefined,
        decompressed: true,
        abort: () => {
          upstream.abort();
          if (!readRes.combinedStream.destroyed) {
            readRes.combinedStream.destroy();
          }
          finishLargeJs();
        },
      };
    }

    // Stream everything else (WebP/AVIF/PNG/JPEG, WOFF2/TTF/OTF, MP4/WebM, PDF, large JS)
    // Tap small public static binary/font/image streams <= 1MB so repeat loads hit cache in 0ms
    const shouldCollectForCache =
      cacheInfo.cacheable &&
      !params.rangeHeader &&
      (declaredLength === 0 || declaredLength <= STATIC_CACHE_MAX_ENTRY_BYTES);
    let cacheChunks: Buffer[] | null = shouldCollectForCache ? [] : null;
    let cacheCollectedBytes = 0;

    if (shouldCollectForCache) {
      upstream.stream.on('data', (chunk: Buffer) => {
        if (!cacheChunks) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        cacheCollectedBytes += buf.length;
        if (cacheCollectedBytes > STATIC_CACHE_MAX_ENTRY_BYTES) {
          cacheChunks = null;
          return;
        }
        cacheChunks.push(buf);
      });
    }

    proxyDiagnostics.incStream();
    let streamClosed = false;
    const finishStream = (completedCleanly: boolean) => {
      if (streamClosed) return;
      streamClosed = true;
      if (completedCleanly && cacheChunks && cacheChunks.length > 0) {
        staticAssetCache.set(
          `bin:${targetUrl}`,
          {
            statusCode: upstream.statusCode,
            contentType: upstream.contentType,
            body: Buffer.concat(cacheChunks),
            etag: upstream.headers['etag'],
            lastModified: upstream.headers['last-modified'],
          },
          cacheInfo.ttlMs
        );
      }
      cacheChunks = null;
      proxyDiagnostics.decStream();
      releaseOnce();
    };
    upstream.stream.once('end', () => finishStream(true));
    upstream.stream.once('close', () => finishStream(false));
    upstream.stream.once('error', () => finishStream(false));

    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'asset',
      method: 'GET',
      originalUrl: upstream.finalUrl,
      proxiedUrl: '/browser/asset',
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      durationMs: Date.now() - startedAt,
      bytes: declaredLength,
      streamed: true,
      ok: upstream.statusCode < 400,
    });

    return {
      kind: 'stream',
      statusCode: upstream.statusCode,
      stream: upstream.stream,
      contentType: upstream.contentType,
      headers: filterSafeResponseHeaders(upstream.headers),
      cacheControl: cacheInfo.cacheable && !params.rangeHeader ? 'private, max-age=120' : undefined,
      decompressed: upstream.decompressed,
      abort: () => {
        upstream.abort();
        finishStream(false);
      },
    };
  } catch (err) {
    releaseOnce();
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'asset',
      method: 'GET',
      originalUrl: targetUrl,
      proxiedUrl: '/browser/asset',
      statusCode: 0,
      durationMs: Date.now() - startedAt,
      ok: false,
      errorType: err instanceof Error ? err.name : 'Error',
    });
    throw err;
  }
}

export async function handleBrowserDownloadStreamRequest(params: {
  sessionId: string;
  encryptedToken: string;
  signal?: AbortSignal;
}): Promise<BrowserDownloadStreamResult> {
  const session = requireSession(params.sessionId);
  const targetUrl = decryptTarget(session, params.encryptedToken);
  return executeBrowserDownloadStream(session, targetUrl, params.signal);
}

export async function handleBrowserDownloadStreamByTargetUrl(params: {
  sessionId: string;
  targetUrl: string;
  signal?: AbortSignal;
}): Promise<BrowserDownloadStreamResult> {
  const session = requireSession(params.sessionId);
  const validated = validateTargetUrl(params.targetUrl, config.allowedPorts).toString();
  return executeBrowserDownloadStream(session, validated, params.signal);
}

async function executeBrowserDownloadStream(
  session: BrowserSession,
  targetUrl: string,
  signal?: AbortSignal
): Promise<BrowserDownloadStreamResult> {
  const startedAt = Date.now();
  const releaseSlot = acquireHttpSlot();
  let slotReleased = false;
  const releaseOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseSlot();
  };

  try {
    const upstream = await fetchStreamWithSsrfGuard(targetUrl, {
      timeoutMs: Math.max(config.proxyTimeoutMs, 30_000),
      maxBytes: config.streamMaxBytes,
      maxRedirects: config.maxRedirects,
      allowedPorts: config.allowedPorts,
      cookieJar: session.cookieJar,
      signal,
    });

    proxyDiagnostics.incStream();
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      proxyDiagnostics.decStream();
      releaseOnce();
    };
    upstream.stream.once('end', finish);
    upstream.stream.once('close', finish);
    upstream.stream.once('error', finish);

    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'download',
      method: 'GET',
      originalUrl: upstream.finalUrl,
      proxiedUrl: '/browser/download',
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      durationMs: Date.now() - startedAt,
      bytes: Number.parseInt(upstream.headers['content-length'] || '0', 10) || 0,
      streamed: true,
      ok: upstream.statusCode < 400,
    });

    return {
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      contentDisposition: buildSafeContentDisposition(
        upstream.headers['content-disposition'],
        upstream.finalUrl
      ),
      contentLength: upstream.decompressed ? undefined : upstream.headers['content-length'],
      stream: upstream.stream,
      abort: () => {
        upstream.abort();
        finish();
      },
    };
  } catch (err) {
    releaseOnce();
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'download',
      method: 'GET',
      originalUrl: targetUrl,
      proxiedUrl: '/browser/download',
      statusCode: 0,
      durationMs: Date.now() - startedAt,
      ok: false,
      errorType: err instanceof Error ? err.name : 'Error',
    });
    throw err;
  }
}

/**
 * Legacy Base64 JSON API proxy handler kept for backward compatibility.
 */
export async function handleBrowserApiProxyRequest(
  req: BrowserApiRequest
): Promise<BrowserApiResult> {
  const startedAt = Date.now();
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

  const releaseSlot = acquireHttpSlot();
  try {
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

    const safeHeaders = filterSafeResponseHeaders(upstream.headers);

    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'fetch',
      method,
      originalUrl: upstream.finalUrl,
      proxiedUrl: '/browser/request',
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      durationMs: Date.now() - startedAt,
      bytes: upstream.body.length,
      streamed: false,
      ok: upstream.statusCode < 400,
    });

    logger.info('browser_proxy.api.ok', {
      method,
      statusCode: upstream.statusCode,
      bytes: upstream.body.length,
    });

    return {
      status: upstream.statusCode,
      statusText: upstream.statusText,
      finalUrl: upstream.finalUrl,
      headers: safeHeaders,
      bodyBase64: upstream.body.toString('base64'),
    };
  } catch (err) {
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'fetch',
      method,
      originalUrl: validated.toString(),
      proxiedUrl: '/browser/request',
      statusCode: 0,
      durationMs: Date.now() - startedAt,
      ok: false,
      errorType: err instanceof Error ? err.name : 'Error',
    });
    throw err;
  } finally {
    releaseSlot();
  }
}

/**
 * Streaming binary API proxy handler (zero Base64 encoding overhead).
 */
export async function handleBrowserApiStreamRequest(
  req: BrowserApiStreamRequest
): Promise<BrowserApiStreamResult> {
  const startedAt = Date.now();
  const session = requireSession(req.sessionId);
  const validated = validateTargetUrl(req.targetUrl, config.allowedPorts);

  const upperMethod = String(req.method || 'GET').toUpperCase() as AllowedHttpMethod;
  const method: AllowedHttpMethod = ALLOWED_METHODS.has(upperMethod) ? upperMethod : 'GET';

  const releaseSlot = acquireHttpSlot();
  let slotReleased = false;
  const releaseOnce = () => {
    if (slotReleased) return;
    slotReleased = true;
    releaseSlot();
  };

  try {
    const upstream = await fetchStreamWithSsrfGuard(validated.toString(), {
      timeoutMs: config.proxyTimeoutMs,
      maxBytes: config.streamMaxBytes,
      maxRedirects: config.maxRedirects,
      allowedPorts: config.allowedPorts,
      method,
      headers: req.headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : req.body,
      cookieJar: session.cookieJar,
      signal: req.signal,
    });

    proxyDiagnostics.incStream();
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      proxyDiagnostics.decStream();
      releaseOnce();
    };
    upstream.stream.once('end', finish);
    upstream.stream.once('close', finish);
    upstream.stream.once('error', finish);

    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'fetch',
      method,
      originalUrl: upstream.finalUrl,
      proxiedUrl: '/browser/fetch',
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      durationMs: Date.now() - startedAt,
      bytes: Number.parseInt(upstream.headers['content-length'] || '0', 10) || 0,
      streamed: true,
      ok: upstream.statusCode < 400,
    });

    return {
      status: upstream.statusCode,
      statusText: upstream.statusText,
      finalUrl: upstream.finalUrl,
      contentType: upstream.contentType,
      headers: filterSafeResponseHeaders(upstream.headers),
      stream: upstream.stream,
      decompressed: upstream.decompressed,
      abort: () => {
        upstream.abort();
        finish();
      },
    };
  } catch (err) {
    releaseOnce();
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'fetch',
      method,
      originalUrl: validated.toString(),
      proxiedUrl: '/browser/fetch',
      statusCode: 0,
      durationMs: Date.now() - startedAt,
      ok: false,
      errorType: err instanceof Error ? err.name : 'Error',
    });
    throw err;
  }
}

/**
 * Streaming Server-Sent Events (EventSource) proxy handler.
 */
export async function handleBrowserEventSourceRequest(params: {
  sessionId: string;
  targetUrl: string;
  lastEventId?: string;
  signal?: AbortSignal;
}): Promise<BrowserApiStreamResult> {
  const startedAt = Date.now();
  const session = requireSession(params.sessionId);
  const validated = validateTargetUrl(params.targetUrl, config.allowedPorts);

  const releaseSse = acquireSseSlot(session.sessionId);
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    releaseSse();
  };

  try {
    const reqHeaders: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    };
    if (params.lastEventId && !/[\r\n\0]/.test(params.lastEventId)) {
      reqHeaders['Last-Event-ID'] = params.lastEventId;
    }

    const upstream = await fetchStreamWithSsrfGuard(validated.toString(), {
      timeoutMs: config.proxyTimeoutMs,
      maxBytes: config.streamMaxBytes,
      maxRedirects: config.maxRedirects,
      allowedPorts: config.allowedPorts,
      method: 'GET',
      headers: reqHeaders,
      cookieJar: session.cookieJar,
      signal: params.signal,
      isStreamingEvent: true,
    });

    const finish = () => releaseOnce();
    upstream.stream.once('end', finish);
    upstream.stream.once('close', finish);
    upstream.stream.once('error', finish);

    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'events',
      method: 'GET',
      originalUrl: upstream.finalUrl,
      proxiedUrl: '/browser/events',
      statusCode: upstream.statusCode,
      contentType: upstream.contentType,
      durationMs: Date.now() - startedAt,
      streamed: true,
      ok: upstream.statusCode < 400,
    });

    return {
      status: upstream.statusCode,
      statusText: upstream.statusText,
      finalUrl: upstream.finalUrl,
      contentType: upstream.contentType,
      headers: filterSafeResponseHeaders(upstream.headers),
      stream: upstream.stream,
      decompressed: upstream.decompressed,
      abort: () => {
        upstream.abort();
        releaseOnce();
      },
    };
  } catch (err) {
    releaseOnce();
    proxyDiagnostics.record({
      sessionId: session.sessionId,
      kind: 'events',
      method: 'GET',
      originalUrl: validated.toString(),
      proxiedUrl: '/browser/events',
      statusCode: 0,
      durationMs: Date.now() - startedAt,
      ok: false,
      errorType: err instanceof Error ? err.name : 'Error',
    });
    throw err;
  }
}
