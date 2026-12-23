import express, { Router } from 'express';
import { config } from '../config.ts';
import {
  BrowserProxyAuthError,
  type BrowserAssetStreamResult,
  handleBrowserApiProxyRequest,
  handleBrowserApiStreamRequest,
  handleBrowserAssetStreamByTargetUrl,
  handleBrowserAssetStreamRequest,
  handleBrowserDownloadStreamByTargetUrl,
  handleBrowserDownloadStreamRequest,
  handleBrowserEventSourceRequest,
  handleBrowserPageRequest,
} from '../proxy/browserProxyService.ts';
import { browserSessionStore } from '../proxy/browserSessionStore.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import {
  ConcurrencyLimitError,
  FetchTimeoutError,
  ResponseTooLargeError,
} from '../security/ssrfFetcher.ts';
import { InvalidTargetUrlError, validateTargetUrl } from '../security/urlValidator.ts';
import { sendMaybeCompressed } from '../utils/httpCompression.ts';
import { logger } from '../utils/logger.ts';
import { proxyDiagnostics } from '../utils/proxyDiagnostics.ts';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function getProxyOrigin(req: express.Request): string {
  const protoRaw = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoRaw === 'string' && protoRaw.trim()
      ? protoRaw.split(',')[0].trim()
      : req.protocol || 'http';
  const hostRaw = req.headers['x-forwarded-host'] || req.headers.host;
  const host =
    typeof hostRaw === 'string' && hostRaw.trim()
      ? hostRaw.split(',')[0].trim()
      : `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function getHostCandidates(req: express.Request): string[] {
  return [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => part.trim()));
}

function isSameOrigin(req: express.Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const candidates = getHostCandidates(req);
  try {
    return candidates.includes(new URL(origin).host);
  } catch {
    return false;
  }
}

/**
 * Strict Origin-aware CORS policy:
 * - Allows exact same-origin requests
 * - Allows opaque 'null' origin ONLY for sandboxed proxy iframe endpoints (which enforce bsid auth)
 * - Rejects arbitrary third-party web origins
 * - Never combines wildcard '*' with credentials
 */
function applyScopedCors(
  req: express.Request,
  res: express.Response,
  options: { allowNullOrigin: boolean; methods: string; exposedHeaders?: string }
): boolean {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');

  if (!origin) {
    return true;
  }

  if (options.allowNullOrigin && origin === 'null') {
    res.setHeader('Access-Control-Allow-Origin', 'null');
    res.setHeader('Access-Control-Allow-Methods', options.methods);
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-Horizon-Session, X-Horizon-Url, X-Horizon-Method, X-Horizon-Headers, Last-Event-ID, Range'
    );
    if (options.exposedHeaders) {
      res.setHeader('Access-Control-Expose-Headers', options.exposedHeaders);
    }
    res.setHeader('Access-Control-Max-Age', '600');
    return true;
  }

  const candidates = getHostCandidates(req);
  try {
    const parsedOrigin = new URL(origin);
    if (candidates.includes(parsedOrigin.host)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', options.methods);
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, X-Horizon-Session, X-Horizon-Url, X-Horizon-Method, X-Horizon-Headers, Last-Event-ID, Range'
      );
      if (options.exposedHeaders) {
        res.setHeader('Access-Control-Expose-Headers', options.exposedHeaders);
      }
      res.setHeader('Access-Control-Max-Age', '600');
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

function applyBrowserIsolationHeaders(
  res: express.Response,
  isHtmlPage: boolean,
  proxyOrigin?: string
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(), camera=(), microphone=(), payment=(), usb=()'
  );

  if (isHtmlPage) {
    const selfSources = proxyOrigin ? `'self' ${proxyOrigin}` : "'self'";
    const connectSources = ["'self'"];
    if (proxyOrigin) {
      connectSources.push(proxyOrigin);
      const wsOrigin = proxyOrigin.replace(/^http/i, 'ws');
      connectSources.push(wsOrigin);
    }
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        `script-src ${selfSources} 'unsafe-inline' 'unsafe-eval'`,
        `style-src ${selfSources} 'unsafe-inline'`,
        `img-src ${selfSources} data: blob:`,
        `font-src ${selfSources} data:`,
        `media-src ${selfSources} blob:`,
        `connect-src ${connectSources.join(' ')}`,
        `frame-src ${selfSources}`,
        "worker-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        `form-action ${selfSources}`,
      ].join('; ')
    );
  } else {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline';");
  }
}

function classifyError(err: unknown): { status: number; code: string; message: string } {
  if (err instanceof BrowserProxyAuthError) {
    return { status: 401, code: 'SESSION_INVALID', message: err.message };
  }
  if (err instanceof SsrfBlockedError) {
    return { status: 403, code: 'SSRF_BLOCKED', message: err.message };
  }
  if (err instanceof InvalidTargetUrlError) {
    return { status: 400, code: 'INVALID_URL', message: err.message };
  }
  if (err instanceof ResponseTooLargeError) {
    return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: err.message };
  }
  if (err instanceof FetchTimeoutError) {
    return { status: 504, code: 'UPSTREAM_TIMEOUT', message: err.message };
  }
  if (err instanceof ConcurrencyLimitError) {
    return { status: 503, code: 'RATE_LIMITED', message: err.message };
  }
  return {
    status: 502,
    code: 'UPSTREAM_ERROR',
    message: err instanceof Error ? err.message : 'Failed to fetch target resource',
  };
}

function readRawBodyBounded(req: express.Request, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new ResponseTooLargeError('Request body exceeded size limit'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function decodeMetaHeaders(raw: string | string[] | undefined): Record<string, string> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const decoded = decodeURIComponent(raw);
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return undefined;
  }
}

function sendHtmlError(
  res: express.Response,
  tabId: string,
  classified: { status: number; code: string; message: string },
  proxyOrigin?: string
): void {
  applyBrowserIsolationHeaders(res, true, proxyOrigin);
  const notifyPayload = safeJson({
    type: 'HORIZON_BROWSER_ERROR',
    tabId,
    code: classified.code,
    message: classified.message,
  });
  res
    .status(classified.status)
    .type('text/html; charset=utf-8')
    .send(
      `<!doctype html><html><head><meta charset="utf-8"><title>Error</title></head>` +
        `<body style="font-family:system-ui,sans-serif;padding:24px;color:#1f2937;background:#f9fafb;">` +
        `<h2 style="margin:0 0 8px 0;font-size:16px;">Proxy Error (${escapeHtml(classified.code)})</h2>` +
        `<p style="margin:0;font-size:14px;color:#4b5563;">${escapeHtml(classified.message)}</p>` +
        `<script>try{window.parent.postMessage(${notifyPayload},'*');}catch(e){}</script>` +
        `</body></html>`
    );
}

async function sendAssetStreamResult(
  req: express.Request,
  res: express.Response,
  result: BrowserAssetStreamResult
): Promise<void> {
  applyBrowserIsolationHeaders(res, false);
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  if (result.kind === 'buffered') {
    if (result.cacheControl) {
      res.setHeader('Cache-Control', result.cacheControl);
    }
    if (result.etag) res.setHeader('ETag', result.etag);
    if (result.lastModified) res.setHeader('Last-Modified', result.lastModified);
    await sendMaybeCompressed(req, res, result.statusCode, result.contentType, result.body);
    return;
  }

  if (result.cacheControl) {
    res.setHeader('Cache-Control', result.cacheControl);
  }
  if (result.headers['accept-ranges']) res.setHeader('Accept-Ranges', result.headers['accept-ranges']);
  if (result.headers['content-range']) res.setHeader('Content-Range', result.headers['content-range']);
  if (result.headers['etag']) res.setHeader('ETag', result.headers['etag']);
  if (result.headers['last-modified']) res.setHeader('Last-Modified', result.headers['last-modified']);
  if (!result.decompressed && result.headers['content-length']) {
    res.setHeader('Content-Length', result.headers['content-length']);
  }
  res.status(result.statusCode).setHeader('Content-Type', result.contentType);

  res.on('close', () => {
    if (!res.writableEnded) result.abort();
  });
  result.stream.on('error', () => {
    result.abort();
    if (!res.headersSent) res.status(502).end();
    else res.end();
  });
  result.stream.pipe(res);
}

const FETCH_EXPOSED_HEADERS =
  'X-Horizon-Status, X-Horizon-Status-Text, X-Horizon-Final-Url, X-Horizon-Headers, X-Horizon-Proxy-Error';

export function createBrowserProxyRouter(): Router {
  const router = Router();
  const jsonParser = express.json({ limit: '2mb' });

  // Create an isolated Web Proxy Browser session (own AES key + own CookieJar)
  router.post('/api/browser/session', (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin mismatch' });
      return;
    }
    const session = browserSessionStore.createSession();
    logger.info('browser_proxy.session.created');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      cookieCount: session.cookieJar.count(),
    });
  });

  // Read non-sensitive session status (cookie count + expiry, never cookie values or keys)
  router.get('/api/browser/session/info', (req, res) => {
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const session = browserSessionStore.getSession(bsid);
    if (!session) {
      res.status(401).json({ error: 'Session invalid or expired' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      expiresAt: session.expiresAt,
      cookieCount: session.cookieJar.count(),
    });
  });

  // Safe diagnostics endpoint scoped to caller's session (zero cookies, headers, tokens, or bodies)
  router.get('/api/browser/diagnostics', (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin mismatch' });
      return;
    }
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const session = browserSessionStore.getSession(bsid);
    if (!session) {
      res.status(401).json({ error: 'Session invalid or expired' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      stats: proxyDiagnostics.getStats(),
      entries: proxyDiagnostics.getEntriesForSession(bsid, 100),
    });
  });

  // Clear cookies in the caller's session without affecting other sessions
  router.post('/api/browser/session/clear-cookies', jsonParser, (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin mismatch' });
      return;
    }
    const bsid = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    if (!browserSessionStore.clearCookies(bsid)) {
      res.status(401).json({ error: 'Session invalid or expired' });
      return;
    }
    logger.info('browser_proxy.cookies.cleared');
    res.json({ ok: true, cookieCount: 0 });
  });

  // Destroy a browser session
  router.post('/api/browser/session/destroy', jsonParser, (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin mismatch' });
      return;
    }
    const bsid = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    if (bsid) browserSessionStore.deleteSession(bsid);
    res.json({ ok: true });
  });

  // Validate and AES-256-GCM encrypt a URL on the server for /browser/page navigation
  router.post('/api/browser/navigate-url', jsonParser, (req, res) => {
    if (!isSameOrigin(req)) {
      res.status(403).json({ error: 'Origin mismatch' });
      return;
    }
    const bsid = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const tabId = typeof req.body?.tabId === 'string' ? req.body.tabId.trim().slice(0, 80) : '';

    const session = browserSessionStore.getSession(bsid);
    if (!session) {
      res.status(401).json({ error: 'Session expired. Please retry.' });
      return;
    }

    try {
      const validated = validateTargetUrl(rawUrl, config.allowedPorts).toString();
      const token = browserSessionStore.encryptUrlForSession(session, validated);
      const params = new URLSearchParams({ bsid: session.sessionId, u: token });
      if (tabId) params.set('btab', tabId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        normalizedUrl: validated,
        proxySrc: `/browser/page?${params.toString()}`,
      });
    } catch (err) {
      const classified = classifyError(err);
      res.status(classified.status).json({ error: classified.message, code: classified.code });
    }
  });

  router.options('/browser/resolve', (req, res) => {
    const ok = applyScopedCors(req, res, { allowNullOrigin: true, methods: 'GET, HEAD, OPTIONS' });
    res.status(ok ? 204 : 403).end();
  });

  // GET /browser/resolve?bsid=...&kind=asset|page|download&url=<url>&btab=<tab>[&direct=1]
  // With direct=1 (asset/download), serves directly in 1 roundtrip; otherwise returns 302 redirect.
  router.get('/browser/resolve', async (req, res) => {
    const startedAt = Date.now();
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const kind = typeof req.query.kind === 'string' ? req.query.kind.trim().toLowerCase() : 'asset';
    const tabId = typeof req.query.btab === 'string' ? req.query.btab.trim().slice(0, 80) : '';
    const direct = req.query.direct === '1';

    if (direct) {
      if (!applyScopedCors(req, res, { allowNullOrigin: true, methods: 'GET, HEAD, OPTIONS' })) {
        applyBrowserIsolationHeaders(res, false);
        res.status(403).type('text/plain').send('Origin not allowed');
        return;
      }

      if (!bsid || !rawUrl) {
        applyBrowserIsolationHeaders(res, false);
        res.status(400).type('text/plain').send('Missing asset routing parameters');
        return;
      }

      const abortController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) abortController.abort();
      });

      try {
        if (kind === 'download') {
          const dl = await handleBrowserDownloadStreamByTargetUrl({
            sessionId: bsid,
            targetUrl: rawUrl,
            signal: abortController.signal,
          });
          applyBrowserIsolationHeaders(res, false);
          res.setHeader('Content-Type', dl.contentType);
          res.setHeader('Content-Disposition', dl.contentDisposition);
          if (dl.contentLength) res.setHeader('Content-Length', dl.contentLength);
          res.status(dl.statusCode);
          res.on('close', () => {
            if (!res.writableEnded) dl.abort();
          });
          dl.stream.on('error', () => {
            dl.abort();
            if (!res.headersSent) res.status(502).end();
            else res.end();
          });
          dl.stream.pipe(res);
          return;
        }

        if (kind === 'asset') {
          const result = await handleBrowserAssetStreamByTargetUrl({
            sessionId: bsid,
            targetUrl: rawUrl,
            rangeHeader: typeof req.headers.range === 'string' ? req.headers.range : undefined,
            ifNoneMatch:
              typeof req.headers['if-none-match'] === 'string'
                ? req.headers['if-none-match']
                : undefined,
            ifModifiedSince:
              typeof req.headers['if-modified-since'] === 'string'
                ? req.headers['if-modified-since']
                : undefined,
            signal: abortController.signal,
          });
          await sendAssetStreamResult(req, res, result);
          return;
        }
      } catch (err) {
        if (abortController.signal.aborted || res.headersSent) return;
        const classified = classifyError(err);
        applyBrowserIsolationHeaders(res, false);
        if (classified.status === 503) res.setHeader('Retry-After', '1');
        res.status(classified.status).type('text/plain').send(classified.message);
        return;
      }
    }

    const session = browserSessionStore.getSession(bsid);
    if (!session) {
      applyBrowserIsolationHeaders(res, false);
      res.status(401).type('text/plain').send('Session invalid or expired');
      return;
    }

    try {
      const validated = validateTargetUrl(rawUrl, config.allowedPorts).toString();
      const token = browserSessionStore.encryptUrlForSession(session, validated);
      const params = new URLSearchParams({ bsid: session.sessionId, u: token });
      let targetPath = '/browser/asset';
      if (kind === 'page') {
        targetPath = '/browser/page';
        if (tabId) params.set('btab', tabId);
      } else if (kind === 'download') {
        targetPath = '/browser/download';
      }

      const redirectUrl = `${targetPath}?${params.toString()}`;
      proxyDiagnostics.record({
        sessionId: session.sessionId,
        kind: 'resolve',
        method: 'GET',
        originalUrl: validated,
        proxiedUrl: targetPath,
        statusCode: 302,
        durationMs: Date.now() - startedAt,
        ok: true,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.redirect(302, redirectUrl);
    } catch (err) {
      const classified = classifyError(err);
      proxyDiagnostics.record({
        sessionId: bsid,
        kind: 'resolve',
        method: 'GET',
        originalUrl: rawUrl,
        proxiedUrl: '/browser/resolve',
        statusCode: classified.status,
        durationMs: Date.now() - startedAt,
        ok: false,
        errorType: classified.code,
      });
      applyBrowserIsolationHeaders(res, false);
      res.status(classified.status).type('text/plain').send(classified.message);
    }
  });

  // GET /browser/page?bsid=...&u=<enc>&btab=...
  router.get('/browser/page', async (req, res) => {
    const proxyOrigin = getProxyOrigin(req);
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';
    const tabId = typeof req.query.btab === 'string' ? req.query.btab.trim().slice(0, 80) : '';

    if (!bsid || !token) {
      sendHtmlError(
        res,
        tabId,
        {
          status: 400,
          code: 'INVALID_REQUEST',
          message: 'Missing browser session or encrypted URL token.',
        },
        proxyOrigin
      );
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    const extraQuery: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === 'string' || Array.isArray(v)) extraQuery[k] = v as string | string[];
    }

    try {
      const result = await handleBrowserPageRequest({
        sessionId: bsid,
        encryptedToken: token,
        tabId,
        proxyOrigin,
        extraQuery,
        signal: abortController.signal,
      });

      if (result.kind === 'html') {
        applyBrowserIsolationHeaders(res, true, proxyOrigin);
        await sendMaybeCompressed(req, res, result.statusCode, 'text/html; charset=utf-8', result.html);
        return;
      }
      if (result.kind === 'css') {
        applyBrowserIsolationHeaders(res, false);
        await sendMaybeCompressed(req, res, result.statusCode, 'text/css; charset=utf-8', result.css);
        return;
      }
      applyBrowserIsolationHeaders(res, false);
      if (result.contentDisposition) {
        res.setHeader('Content-Disposition', result.contentDisposition);
      }
      await sendMaybeCompressed(req, res, result.statusCode, result.contentType, result.body);
    } catch (err) {
      if (abortController.signal.aborted || res.headersSent) return;
      const classified = classifyError(err);
      logger.warn('browser_proxy.page.failed', {
        code: classified.code,
        status: classified.status,
        reason: err instanceof Error ? err.message : 'unknown',
      });
      sendHtmlError(res, tabId, classified, proxyOrigin);
    }
  });

  // POST /browser/form?bsid=...&u=<enc>&btab=...
  router.post('/browser/form', async (req, res) => {
    const proxyOrigin = getProxyOrigin(req);
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';
    const tabId = typeof req.query.btab === 'string' ? req.query.btab.trim().slice(0, 80) : '';

    if (!bsid || !token) {
      sendHtmlError(
        res,
        tabId,
        {
          status: 400,
          code: 'INVALID_REQUEST',
          message: 'Missing browser session or encrypted form target.',
        },
        proxyOrigin
      );
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const contentType = String(req.headers['content-type'] || 'application/x-www-form-urlencoded');
      let requestBody: Buffer;
      if (
        contentType.toLowerCase().startsWith('application/x-www-form-urlencoded') &&
        req.body &&
        typeof req.body === 'object'
      ) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
          if (typeof v === 'string') params.append(k, v);
          else if (Array.isArray(v)) {
            for (const item of v) if (typeof item === 'string') params.append(k, item);
          }
        }
        requestBody = Buffer.from(params.toString(), 'utf8');
      } else {
        requestBody = await readRawBodyBounded(req, 2 * 1024 * 1024);
      }

      const result = await handleBrowserPageRequest({
        sessionId: bsid,
        encryptedToken: token,
        tabId,
        proxyOrigin,
        method: 'POST',
        requestHeaders: { 'Content-Type': contentType },
        requestBody,
        signal: abortController.signal,
      });

      if (result.kind === 'html') {
        applyBrowserIsolationHeaders(res, true, proxyOrigin);
        await sendMaybeCompressed(req, res, result.statusCode, 'text/html; charset=utf-8', result.html);
        return;
      }
      if (result.kind === 'css') {
        applyBrowserIsolationHeaders(res, false);
        await sendMaybeCompressed(req, res, result.statusCode, 'text/css; charset=utf-8', result.css);
        return;
      }
      applyBrowserIsolationHeaders(res, false);
      if (result.contentDisposition) {
        res.setHeader('Content-Disposition', result.contentDisposition);
      }
      await sendMaybeCompressed(req, res, result.statusCode, result.contentType, result.body);
    } catch (err) {
      if (abortController.signal.aborted || res.headersSent) return;
      const classified = classifyError(err);
      logger.warn('browser_proxy.form.failed', {
        code: classified.code,
        status: classified.status,
        reason: err instanceof Error ? err.message : 'unknown',
      });
      sendHtmlError(res, tabId, classified, proxyOrigin);
    }
  });

  // OPTIONS preflight for /browser/asset
  router.options('/browser/asset', (req, res) => {
    const ok = applyScopedCors(req, res, { allowNullOrigin: true, methods: 'GET, HEAD, OPTIONS' });
    res.status(ok ? 204 : 403).end();
  });

  // GET /browser/asset?bsid=...&u=<enc> (streaming-first, Range-aware, scoped CORS)
  router.get('/browser/asset', async (req, res) => {
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';

    if (!applyScopedCors(req, res, { allowNullOrigin: true, methods: 'GET, HEAD, OPTIONS' })) {
      applyBrowserIsolationHeaders(res, false);
      res.status(403).type('text/plain').send('Origin not allowed');
      return;
    }

    if (!bsid || !token) {
      applyBrowserIsolationHeaders(res, false);
      res.status(400).type('text/plain').send('Missing asset routing parameters');
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const result = await handleBrowserAssetStreamRequest({
        sessionId: bsid,
        encryptedToken: token,
        rangeHeader: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        ifNoneMatch: typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined,
        ifModifiedSince: typeof req.headers['if-modified-since'] === 'string' ? req.headers['if-modified-since'] : undefined,
        signal: abortController.signal,
      });

      await sendAssetStreamResult(req, res, result);
    } catch (err) {
      if (abortController.signal.aborted || res.headersSent) return;
      const classified = classifyError(err);
      logger.warn('browser_proxy.asset.failed', {
        code: classified.code,
        status: classified.status,
        reason: err instanceof Error ? err.message : 'unknown',
      });
      applyBrowserIsolationHeaders(res, false);
      if (classified.status === 503) res.setHeader('Retry-After', '1');
      res.status(classified.status).type('text/plain').send(classified.message);
    }
  });

  // GET /browser/download?bsid=...&u=<enc> (streaming download with sanitized Content-Disposition)
  router.get('/browser/download', async (req, res) => {
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';

    if (!bsid || !token) {
      applyBrowserIsolationHeaders(res, false);
      res.status(400).type('text/plain').send('Missing download parameters');
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const result = await handleBrowserDownloadStreamRequest({
        sessionId: bsid,
        encryptedToken: token,
        signal: abortController.signal,
      });

      applyBrowserIsolationHeaders(res, false);
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Content-Disposition', result.contentDisposition);
      if (result.contentLength) res.setHeader('Content-Length', result.contentLength);
      res.status(result.statusCode);

      res.on('close', () => {
        if (!res.writableEnded) result.abort();
      });
      result.stream.on('error', () => {
        result.abort();
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      result.stream.pipe(res);
    } catch (err) {
      if (abortController.signal.aborted || res.headersSent) return;
      const classified = classifyError(err);
      logger.warn('browser_proxy.download.failed', {
        code: classified.code,
        status: classified.status,
        reason: err instanceof Error ? err.message : 'unknown',
      });
      applyBrowserIsolationHeaders(res, false);
      res.status(classified.status).type('text/plain').send(classified.message);
    }
  });

  // OPTIONS preflight for streaming /browser/fetch
  router.options('/browser/fetch', (req, res) => {
    const ok = applyScopedCors(req, res, {
      allowNullOrigin: true,
      methods: 'POST, OPTIONS',
      exposedHeaders: FETCH_EXPOSED_HEADERS,
    });
    res.status(ok ? 204 : 403).end();
  });

  // POST /browser/fetch (binary streaming Fetch/XHR relay — zero Base64 encoding)
  router.post('/browser/fetch', async (req, res) => {
    const ok = applyScopedCors(req, res, {
      allowNullOrigin: true,
      methods: 'POST, OPTIONS',
      exposedHeaders: FETCH_EXPOSED_HEADERS,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (!ok) {
      res.setHeader('X-Horizon-Proxy-Error', '1');
      res.status(403).json({ ok: false, code: 'ORIGIN_DENIED', error: 'Origin not allowed' });
      return;
    }

    const bsid =
      typeof req.headers['x-horizon-session'] === 'string'
        ? req.headers['x-horizon-session'].trim()
        : '';
    const targetUrl =
      typeof req.headers['x-horizon-url'] === 'string' ? req.headers['x-horizon-url'].trim() : '';
    const method =
      typeof req.headers['x-horizon-method'] === 'string'
        ? req.headers['x-horizon-method'].trim()
        : 'GET';
    const upstreamHeaders = decodeMetaHeaders(req.headers['x-horizon-headers']) ?? {};

    // Preserve browser-generated multipart/form-data Content-Type boundary if present
    const outerCt = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const hasInnerCt = Object.keys(upstreamHeaders).some((k) => k.toLowerCase() === 'content-type');
    if (!hasInnerCt && outerCt.toLowerCase().startsWith('multipart/form-data')) {
      upstreamHeaders['Content-Type'] = outerCt;
    }

    if (!bsid || !targetUrl) {
      res.setHeader('X-Horizon-Proxy-Error', '1');
      res.status(400).json({ ok: false, code: 'INVALID_REQUEST', error: 'Missing session or URL' });
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const upperMethod = method.toUpperCase();
      let requestBody: Buffer | undefined;
      if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        requestBody = await readRawBodyBounded(req, config.maxResponseBytes);
      }

      const result = await handleBrowserApiStreamRequest({
        sessionId: bsid,
        targetUrl,
        method: upperMethod,
        headers: upstreamHeaders,
        body: requestBody,
        signal: abortController.signal,
      });

      const noBody =
        upperMethod === 'HEAD' ||
        result.status === 101 ||
        result.status === 204 ||
        result.status === 205 ||
        result.status === 304;

      res.setHeader('X-Horizon-Status', String(result.status));
      res.setHeader('X-Horizon-Status-Text', result.statusText.replace(/[\r\n]/g, ' '));
      res.setHeader('X-Horizon-Final-Url', result.finalUrl.replace(/[\r\n]/g, ''));
      res.setHeader('X-Horizon-Headers', encodeURIComponent(JSON.stringify(result.headers)));
      res.setHeader('Content-Type', result.contentType || 'application/octet-stream');
      res.status(200);

      if (noBody) {
        result.abort();
        res.end();
        return;
      }

      res.on('close', () => {
        if (!res.writableEnded) result.abort();
      });
      result.stream.on('error', () => {
        result.abort();
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      result.stream.pipe(res);
    } catch (err) {
      if (abortController.signal.aborted || res.headersSent) return;
      const classified = classifyError(err);
      logger.warn('browser_proxy.fetch.failed', {
        code: classified.code,
        status: classified.status,
        reason: err instanceof Error ? err.message : 'unknown',
      });
      res.setHeader('X-Horizon-Proxy-Error', '1');
      if (classified.status === 503) res.setHeader('Retry-After', '1');
      res.status(classified.status).json({
        ok: false,
        code: classified.code,
        error: classified.message,
      });
    }
  });

  // OPTIONS preflight for EventSource SSE
  router.options('/browser/events', (req, res) => {
    const ok = applyScopedCors(req, res, { allowNullOrigin: true, methods: 'GET, OPTIONS' });
    res.status(ok ? 204 : 403).end();
  });

  // GET /browser/events?bsid=...&url=...&lastEventId=... (streaming Server-Sent Events relay)
  router.get('/browser/events', async (req, res) => {
    const ok = applyScopedCors(req, res, { allowNullOrigin: true, methods: 'GET, OPTIONS' });
    if (!ok) {
      res.status(403).type('text/plain').send('Origin not allowed');
      return;
    }

    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const lastEventIdHeader =
      typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'].trim() : '';
    const lastEventIdQuery =
      typeof req.query.lastEventId === 'string' ? req.query.lastEventId.trim() : '';
    const lastEventId = lastEventIdHeader || lastEventIdQuery || undefined;

    if (!bsid || !targetUrl) {
      res.status(400).type('text/plain').send('Missing session or EventSource URL');
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const result = await handleBrowserEventSourceRequest({
        sessionId: bsid,
        targetUrl,
        lastEventId,
        signal: abortController.signal,
      });

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(result.status >= 200 && result.status < 300 ? 200 : result.status);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      res.on('close', () => {
        if (!res.writableEnded) result.abort();
      });
      result.stream.on('error', () => {
        result.abort();
        res.end();
      });
      result.stream.pipe(res);
    } catch (err) {
      if (abortController.signal.aborted || res.headersSent) return;
      const classified = classifyError(err);
      logger.warn('browser_proxy.events.failed', {
        code: classified.code,
        status: classified.status,
        reason: err instanceof Error ? err.message : 'unknown',
      });
      res.status(classified.status).type('text/plain').send(classified.message);
    }
  });

  // CORS preflight for legacy /browser/request endpoint
  router.options('/browser/request', (req, res) => {
    const ok = applyScopedCors(req, res, { allowNullOrigin: true, methods: 'POST, OPTIONS' });
    res.status(ok ? 204 : 403).end();
  });

  // Legacy Base64 JSON fetch / XMLHttpRequest endpoint (retained for backward compatibility)
  router.post('/browser/request', jsonParser, async (req, res) => {
    const ok = applyScopedCors(req, res, { allowNullOrigin: true, methods: 'POST, OPTIONS' });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (!ok) {
      res.status(403).json({ ok: false, code: 'ORIGIN_DENIED', error: 'Origin not allowed' });
      return;
    }

    const bsid = typeof req.body?.bsid === 'string' ? req.body.bsid.trim() : '';
    const targetUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const method = typeof req.body?.method === 'string' ? req.body.method.trim() : 'GET';
    const rawHeaders =
      req.body?.headers && typeof req.body.headers === 'object' && !Array.isArray(req.body.headers)
        ? (req.body.headers as Record<string, string>)
        : undefined;
    const bodyBase64 =
      typeof req.body?.bodyBase64 === 'string' ? req.body.bodyBase64 : undefined;

    if (!bsid || !targetUrl) {
      res.status(400).json({ ok: false, error: 'Missing session or target URL' });
      return;
    }

    try {
      const result = await handleBrowserApiProxyRequest({
        sessionId: bsid,
        targetUrl,
        method,
        headers: rawHeaders,
        bodyBase64,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      const classified = classifyError(err);
      logger.warn('browser_proxy.api.failed', { code: classified.code, status: classified.status });
      res.status(classified.status).json({
        ok: false,
        code: classified.code,
        error: classified.message,
      });
    }
  });

  return router;
}
