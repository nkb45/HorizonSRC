import express, { Router } from 'express';
import { config } from '../config.ts';
import {
  BrowserProxyAuthError,
  handleBrowserApiProxyRequest,
  handleBrowserAssetRequest,
  handleBrowserPageRequest,
} from '../proxy/browserProxyService.ts';
import { browserSessionStore } from '../proxy/browserSessionStore.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import { FetchTimeoutError, ResponseTooLargeError } from '../security/ssrfFetcher.ts';
import { validateTargetUrl, InvalidTargetUrlError } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';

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

function applyBrowserIsolationHeaders(res: express.Response, isHtmlPage: boolean): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(), camera=(), microphone=(), payment=(), usb=()'
  );

  if (isHtmlPage) {
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "frame-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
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
  return {
    status: 502,
    code: 'UPSTREAM_ERROR',
    message: err instanceof Error ? err.message : 'Failed to fetch target resource',
  };
}

function isSameOrigin(req: express.Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const candidates = [req.headers['x-forwarded-host'], req.headers.host]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap((v) => v.split(',').map((part) => part.trim()));
  try {
    return candidates.includes(new URL(origin).host);
  } catch {
    return false;
  }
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

function sendHtmlError(
  res: express.Response,
  tabId: string,
  classified: { status: number; code: string; message: string }
): void {
  applyBrowserIsolationHeaders(res, true);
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

  // GET /browser/page?bsid=...&u=<enc>&btab=...
  router.get('/browser/page', async (req, res) => {
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';
    const tabId = typeof req.query.btab === 'string' ? req.query.btab.trim().slice(0, 80) : '';

    if (!bsid || !token) {
      sendHtmlError(res, tabId, {
        status: 400,
        code: 'INVALID_REQUEST',
        message: 'Missing browser session or encrypted URL token.',
      });
      return;
    }

    const extraQuery: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === 'string' || Array.isArray(v)) extraQuery[k] = v as string | string[];
    }

    try {
      const result = await handleBrowserPageRequest({
        sessionId: bsid,
        encryptedToken: token,
        tabId,
        proxyOrigin: getProxyOrigin(req),
        extraQuery,
      });

      if (result.kind === 'html') {
        applyBrowserIsolationHeaders(res, true);
        res.status(result.statusCode).type('text/html; charset=utf-8').send(result.html);
        return;
      }
      if (result.kind === 'css') {
        applyBrowserIsolationHeaders(res, false);
        res.status(result.statusCode).type('text/css; charset=utf-8').send(result.css);
        return;
      }
      applyBrowserIsolationHeaders(res, false);
      res.status(result.statusCode).setHeader('Content-Type', result.contentType).send(result.body);
    } catch (err) {
      const classified = classifyError(err);
      logger.warn('browser_proxy.page.failed', { code: classified.code, status: classified.status });
      sendHtmlError(res, tabId, classified);
    }
  });

  // POST /browser/form?bsid=...&u=<enc>&btab=...
  router.post('/browser/form', async (req, res) => {
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';
    const tabId = typeof req.query.btab === 'string' ? req.query.btab.trim().slice(0, 80) : '';

    if (!bsid || !token) {
      sendHtmlError(res, tabId, {
        status: 400,
        code: 'INVALID_REQUEST',
        message: 'Missing browser session or encrypted form target.',
      });
      return;
    }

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
        proxyOrigin: getProxyOrigin(req),
        method: 'POST',
        requestHeaders: { 'Content-Type': contentType },
        requestBody,
      });

      if (result.kind === 'html') {
        applyBrowserIsolationHeaders(res, true);
        res.status(result.statusCode).type('text/html; charset=utf-8').send(result.html);
        return;
      }
      if (result.kind === 'css') {
        applyBrowserIsolationHeaders(res, false);
        res.status(result.statusCode).type('text/css; charset=utf-8').send(result.css);
        return;
      }
      applyBrowserIsolationHeaders(res, false);
      res.status(result.statusCode).setHeader('Content-Type', result.contentType).send(result.body);
    } catch (err) {
      const classified = classifyError(err);
      logger.warn('browser_proxy.form.failed', { code: classified.code, status: classified.status });
      sendHtmlError(res, tabId, classified);
    }
  });

  // GET /browser/asset?bsid=...&u=<enc>
  router.get('/browser/asset', async (req, res) => {
    const bsid = typeof req.query.bsid === 'string' ? req.query.bsid.trim() : '';
    const token = typeof req.query.u === 'string' ? req.query.u.trim() : '';

    if (!bsid || !token) {
      applyBrowserIsolationHeaders(res, false);
      res.status(400).type('text/plain').send('Missing asset routing parameters');
      return;
    }

    try {
      const result = await handleBrowserAssetRequest(bsid, token);
      applyBrowserIsolationHeaders(res, false);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.status(result.statusCode).setHeader('Content-Type', result.contentType).send(result.body);
    } catch (err) {
      const classified = classifyError(err);
      logger.warn('browser_proxy.asset.failed', { code: classified.code, status: classified.status });
      applyBrowserIsolationHeaders(res, false);
      res.status(classified.status).type('text/plain').send(classified.message);
    }
  });

  // CORS preflight for opaque-origin sandboxed iframe fetch/XHR shim
  router.options('/browser/request', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
  });

  // Proxied dynamic fetch / XMLHttpRequest endpoint (authenticated by 192-bit random bsid, no cookies sent to browser)
  router.post('/browser/request', jsonParser, async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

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
