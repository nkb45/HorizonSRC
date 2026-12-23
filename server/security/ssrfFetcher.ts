import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { Transform, PassThrough } from 'node:stream';
import type { LookupAddress } from 'node:dns';
import { assertPublicIp, SsrfBlockedError } from './ipGuard.ts';
import { validateTargetUrl } from './urlValidator.ts';
import type { SessionCookieJar } from '../proxy/cookieJar.ts';

export interface DnsResolvedTarget {
  address: string;
  family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<LookupAddress[]>;

export type AllowedHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export interface SsrfFetchOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  allowedPorts: Set<number>;
  dnsResolver?: DnsResolver;
  method?: AllowedHttpMethod;
  headers?: Record<string, string>;
  body?: Buffer;
  cookieJar?: SessionCookieJar;
  signal?: AbortSignal;
  /** Optional validated http/https Referer explicitly provided by server callers */
  referer?: string;
  /** Keep upstream Content-Encoding untouched only when explicitly requested */
  preserveEncoding?: boolean;
  /** Disable idle socket timeout (for SSE streams) while keeping connect/header timeout */
  isStreamingEvent?: boolean;
}

export interface SsrfFetchResponse {
  finalUrl: string;
  statusCode: number;
  statusText: string;
  contentType: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface SsrfStreamResponse {
  finalUrl: string;
  statusCode: number;
  statusText: string;
  contentType: string;
  headers: Record<string, string>;
  /** Decompressed (or pass-through) readable stream with byte limit enforced */
  stream: NodeJS.ReadableStream;
  /** Whether Content-Encoding was decoded (so callers should omit Content-Encoding/Content-Length) */
  decompressed: boolean;
  /** Immediately aborts the upstream socket and destroys the stream */
  abort: () => void;
}

export class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseTooLargeError';
  }
}

export class FetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FetchTimeoutError';
  }
}

export class ConcurrencyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConcurrencyLimitError';
  }
}

export class FetchAbortedError extends Error {
  constructor(message: string = 'Request aborted') {
    super(message);
    this.name = 'FetchAbortedError';
  }
}

const defaultDnsResolver: DnsResolver = (hostname: string) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX_ENTRIES = 500;

interface DnsCacheEntry {
  records: LookupAddress[];
  target: DnsResolvedTarget;
  targets: DnsResolvedTarget[];
  expiresAt: number;
}

const dnsCache = new Map<string, DnsCacheEntry>();

export function clearDnsCache(): void {
  dnsCache.clear();
}

const keepAliveHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  scheduling: 'lifo',
});

const keepAliveHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  scheduling: 'lifo',
});

function buildOrderedPublicTargets(records: LookupAddress[]): DnsResolvedTarget[] {
  const seen = new Set<string>();
  const ipv4: DnsResolvedTarget[] = [];
  const ipv6: DnsResolvedTarget[] = [];

  for (const record of records) {
    const family: 4 | 6 = record.family === 6 ? 6 : 4;
    const key = `${family}:${record.address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: DnsResolvedTarget = { address: record.address, family };
    if (family === 4) ipv4.push(entry);
    else ipv6.push(entry);
  }

  return [...ipv4, ...ipv6];
}

export async function resolveAndValidateAllDns(
  hostname: string,
  dnsResolver: DnsResolver = defaultDnsResolver
): Promise<DnsResolvedTarget[]> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(bare);
  if (ipVersion === 4 || ipVersion === 6) {
    assertPublicIp(bare);
    return [{ address: bare, family: ipVersion }];
  }

  const useCache = dnsResolver === defaultDnsResolver;
  const cacheKey = bare.toLowerCase();
  const now = Date.now();

  if (useCache) {
    const cached = dnsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      for (const record of cached.records) {
        assertPublicIp(record.address);
      }
      // LRU touch
      dnsCache.delete(cacheKey);
      dnsCache.set(cacheKey, cached);
      return cached.targets;
    }
    if (cached) {
      dnsCache.delete(cacheKey);
    }
  }

  let records: LookupAddress[];
  try {
    records = await dnsResolver(bare);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'DNS_ERROR';
    throw new Error(`DNS resolution failed for host (${code})`);
  }

  if (!records || records.length === 0) {
    throw new Error('DNS resolution returned no addresses');
  }

  // Validate EVERY resolved IP to thwart split-horizon / mixed-record DNS rebinding
  for (const record of records) {
    assertPublicIp(record.address);
  }

  const targets = buildOrderedPublicTargets(records);
  const target = targets[0];

  if (useCache) {
    if (dnsCache.size >= DNS_CACHE_MAX_ENTRIES) {
      const oldest = dnsCache.keys().next().value;
      if (oldest) dnsCache.delete(oldest);
    }
    dnsCache.set(cacheKey, {
      records,
      target,
      targets,
      expiresAt: now + DNS_CACHE_TTL_MS,
    });
  }

  return targets;
}

export async function resolveAndValidateDns(
  hostname: string,
  dnsResolver: DnsResolver = defaultDnsResolver
): Promise<DnsResolvedTarget> {
  const targets = await resolveAndValidateAllDns(hostname, dnsResolver);
  return targets[0];
}

function createByteLimiter(maxBytes: number): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new ResponseTooLargeError(`Response exceeded ${maxBytes} byte limit`));
        return;
      }
      callback(null, chunk);
    },
  });
}

function createDecompressedStream(
  res: http.IncomingMessage,
  maxBytes: number,
  preserveEncoding: boolean
): { stream: NodeJS.ReadableStream; decompressed: boolean; cleanup: () => void } {
  const rawEncoding = (res.headers['content-encoding'] || '').toLowerCase().trim();
  const encoding = preserveEncoding ? '' : rawEncoding;
  const rawLimiter = createByteLimiter(maxBytes);
  const decodedLimiter = createByteLimiter(maxBytes);
  const output = new PassThrough();

  let decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
  let cleaned = false;
  let streamEnded = false;

  output.once('end', () => {
    streamEnded = true;
  });

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (!streamEnded) {
      res.destroy();
    }
    rawLimiter.destroy();
    if (decompressor) decompressor.destroy();
    decodedLimiter.destroy();
    output.destroy();
  };

  const fail = (err: Error) => {
    if (!output.destroyed) {
      output.destroy(err);
    }
    res.destroy();
    rawLimiter.destroy();
    if (decompressor) decompressor.destroy();
    decodedLimiter.destroy();
  };

  res.on('error', fail);
  rawLimiter.on('error', fail);
  decodedLimiter.on('error', fail);

  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decompressor = zlib.createGunzip();
    decompressor.on('error', fail);
    res.pipe(rawLimiter).pipe(decompressor).pipe(decodedLimiter).pipe(output);
    return { stream: output, decompressed: true, cleanup };
  }

  if (encoding === 'deflate' || encoding === 'x-deflate') {
    decompressor = zlib.createInflate();
    decompressor.on('error', fail);
    res.pipe(rawLimiter).pipe(decompressor).pipe(decodedLimiter).pipe(output);
    return { stream: output, decompressed: true, cleanup };
  }

  if (encoding === 'br') {
    decompressor = zlib.createBrotliDecompress();
    decompressor.on('error', fail);
    res.pipe(rawLimiter).pipe(decompressor).pipe(decodedLimiter).pipe(output);
    return { stream: output, decompressed: true, cleanup };
  }

  res.pipe(rawLimiter).pipe(output);
  return { stream: output, decompressed: false, cleanup };
}

function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
  res: http.IncomingMessage,
  req?: http.ClientRequest,
  signal?: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      res.destroy();
      if (req && !req.destroyed) req.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(new FetchAbortedError());
    };

    if (signal) {
      if (signal.aborted) {
        fail(new FetchAbortedError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    stream.on('data', (chunk: Buffer) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', fail);
  });
}

const FORBIDDEN_FORWARD_HEADERS = new Set([
  'host',
  'cookie',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'origin',
  'referer',
  'accept-encoding',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

function sanitizeExplicitReferer(rawReferer: string | undefined): string | null {
  if (!rawReferer || /[\r\n\0]/.test(rawReferer)) return null;
  try {
    const parsed = new URL(rawReferer.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function buildSafeUpstreamHeaders(
  targetUrl: URL,
  customHeaders: Record<string, string> | undefined,
  body: Buffer | undefined,
  cookieHeader: string | null,
  preserveEncoding: boolean,
  isStreamingEvent: boolean,
  useKeepAlive: boolean,
  explicitReferer?: string
): Record<string, string> {
  const out: Record<string, string> = {
    Host: targetUrl.host,
    'User-Agent': 'HorizonSRC-Proxy/1.0',
    Accept: isStreamingEvent
      ? 'text/event-stream'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,text/css,image/avif,image/webp,image/*,*/*;q=0.8',
    'Accept-Encoding': isStreamingEvent || preserveEncoding ? 'identity' : 'gzip, deflate, br',
    Connection: useKeepAlive ? 'keep-alive' : 'close',
  };

  if (customHeaders) {
    for (const [rawKey, rawVal] of Object.entries(customHeaders)) {
      const lower = rawKey.trim().toLowerCase();
      if (!lower || FORBIDDEN_FORWARD_HEADERS.has(lower)) continue;
      if (lower.startsWith('sec-') || lower.startsWith('x-browser-') || lower.startsWith('x-horizon-')) {
        continue;
      }
      if (typeof rawVal !== 'string' || /[\r\n\0]/.test(rawVal)) continue;
      out[rawKey.trim()] = rawVal;
    }
  }

  const safeReferer = sanitizeExplicitReferer(explicitReferer);
  if (safeReferer) {
    out.Referer = safeReferer;
  }

  if (body && body.length > 0) {
    out['Content-Length'] = String(body.length);
  }

  if (cookieHeader) {
    out['Cookie'] = cookieHeader;
  }

  return out;
}

class ConnectPhaseTimeoutError extends FetchTimeoutError {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectPhaseTimeoutError';
  }
}

const RETRYABLE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

function isRetryableConnectFailure(err: unknown): boolean {
  if (err instanceof ConnectPhaseTimeoutError) return true;
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code || '');
    return RETRYABLE_CONNECT_ERROR_CODES.has(code);
  }
  return false;
}

function singlePinnedRequest(
  targetUrl: URL,
  pinned: DnsResolvedTarget,
  timeoutMs: number,
  method: AllowedHttpMethod,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal?: AbortSignal,
  isStreamingEvent?: boolean,
  useKeepAlive: boolean = true,
  connectTimeoutMs?: number
): Promise<{ req: http.ClientRequest; res: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FetchAbortedError());
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const port = targetUrl.port
      ? Number.parseInt(targetUrl.port, 10)
      : isHttps
        ? 443
        : 80;

    // Pin the exact DNS-validated IP at socket connect time to eliminate DNS rebinding TOCTOU
    const pinnedLookup = (
      _hostname: string,
      options: unknown,
      callback: (...args: unknown[]) => void
    ) => {
      const wantsAll =
        typeof options === 'object' &&
        options !== null &&
        'all' in options &&
        Boolean((options as { all?: boolean }).all);
      if (wantsAll) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const effectiveConnectTimeoutMs =
      connectTimeoutMs && connectTimeoutMs > 0 && connectTimeoutMs < timeoutMs
        ? connectTimeoutMs
        : timeoutMs;

    let socketConnected = false;
    let settled = false;

    const bareHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
    const requestOptions: https.RequestOptions & { autoSelectFamily?: boolean } = {
      protocol: targetUrl.protocol,
      hostname: bareHost,
      port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      timeout: effectiveConnectTimeoutMs,
      agent: useKeepAlive ? (isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent) : false,
      lookup: pinnedLookup as unknown as net.LookupFunction,
      autoSelectFamily: false,
      headers,
      ...(isHttps && net.isIP(bareHost) === 0 ? { servername: bareHost } : {}),
    };

    const req = transport.request(requestOptions, (res) => {
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (isStreamingEvent) {
        req.setTimeout(0);
      } else if (effectiveConnectTimeoutMs < timeoutMs) {
        req.setTimeout(timeoutMs);
      }
      resolve({ req, res });
    });

    req.once('socket', (socket) => {
      if (!socket.connecting) {
        socketConnected = true;
        if (!isStreamingEvent && effectiveConnectTimeoutMs < timeoutMs) {
          req.setTimeout(timeoutMs);
        }
        return;
      }
      socket.once('connect', () => {
        socketConnected = true;
        if (!settled && !isStreamingEvent && effectiveConnectTimeoutMs < timeoutMs) {
          req.setTimeout(timeoutMs);
        }
      });
    });

    const onAbort = () => {
      req.destroy(new FetchAbortedError());
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      if (!socketConnected && effectiveConnectTimeoutMs < timeoutMs) {
        req.destroy(
          new ConnectPhaseTimeoutError(
            `Upstream connect timed out after ${effectiveConnectTimeoutMs}ms`
          )
        );
        return;
      }
      req.destroy(new FetchTimeoutError(`Upstream request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      reject(err);
    });

    if (body && body.length > 0 && method !== 'GET' && method !== 'HEAD') {
      req.write(body);
    }

    req.end();
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);

function normalizeResponseHeaders(rawHeaders: http.IncomingHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof v === 'string') {
      normalized[k.toLowerCase()] = v;
    } else if (Array.isArray(v)) {
      normalized[k.toLowerCase()] = v.join(', ');
    }
  }
  return normalized;
}

async function executePinnedWithRedirects(
  initialUrl: string,
  options: SsrfFetchOptions
): Promise<{
  finalUrl: string;
  method: AllowedHttpMethod;
  req: http.ClientRequest;
  res: http.IncomingMessage;
  headers: Record<string, string>;
}> {
  const deadline = Date.now() + options.timeoutMs;
  let currentUrl = initialUrl;
  let currentMethod: AllowedHttpMethod = options.method ?? 'GET';
  let currentBody: Buffer | undefined = options.body;
  let currentHeaders: Record<string, string> | undefined = options.headers;
  let redirects = 0;

  while (true) {
    if (options.signal?.aborted) {
      throw new FetchAbortedError();
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new FetchTimeoutError('Request exceeded total timeout deadline');
    }

    const parsedUrl = validateTargetUrl(currentUrl, options.allowedPorts);
    const pinnedTargets = await resolveAndValidateAllDns(parsedUrl.hostname, options.dnsResolver);

    const useKeepAlive = !options.dnsResolver && !options.isStreamingEvent;
    const cookieHeader = options.cookieJar ? options.cookieJar.getCookieHeader(parsedUrl) : null;
    const upstreamHeaders = buildSafeUpstreamHeaders(
      parsedUrl,
      currentHeaders,
      currentBody,
      cookieHeader,
      Boolean(options.preserveEncoding),
      Boolean(options.isStreamingEvent),
      useKeepAlive,
      options.referer
    );

    let req!: http.ClientRequest;
    let res!: http.IncomingMessage;
    let lastConnectErr: unknown = null;

    for (let i = 0; i < pinnedTargets.length; i++) {
      if (options.signal?.aborted) {
        throw new FetchAbortedError();
      }
      const attemptRemainingMs = deadline - Date.now();
      if (attemptRemainingMs <= 0) {
        throw new FetchTimeoutError('Request exceeded total timeout deadline');
      }
      const hasMoreTargets = i < pinnedTargets.length - 1;
      const connectTimeoutMs = hasMoreTargets
        ? Math.min(
            attemptRemainingMs,
            Math.max(2_000, Math.floor(attemptRemainingMs / Math.min(pinnedTargets.length - i, 3)))
          )
        : undefined;

      try {
        const result = await singlePinnedRequest(
          parsedUrl,
          pinnedTargets[i],
          attemptRemainingMs,
          currentMethod,
          upstreamHeaders,
          currentBody,
          options.signal,
          options.isStreamingEvent,
          useKeepAlive,
          connectTimeoutMs
        );
        req = result.req;
        res = result.res;
        lastConnectErr = null;
        break;
      } catch (err) {
        lastConnectErr = err;
        if (!hasMoreTargets || !isRetryableConnectFailure(err)) {
          throw err;
        }
      }
    }

    if (lastConnectErr) {
      throw lastConnectErr;
    }
    const statusCode = res.statusCode ?? 0;

    // Store upstream Set-Cookie headers inside the isolated session jar on every hop
    if (options.cookieJar && res.headers['set-cookie']) {
      options.cookieJar.setFromHeaders(res.headers['set-cookie'], parsedUrl);
    }

    if (REDIRECT_STATUSES.has(statusCode)) {
      const locationHeader = res.headers.location;
      res.destroy();
      req.destroy();

      if (!locationHeader || Array.isArray(locationHeader)) {
        throw new Error('Invalid redirect Location header');
      }
      if (redirects >= options.maxRedirects) {
        throw new SsrfBlockedError(`Exceeded maximum redirect limit (${options.maxRedirects})`);
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(locationHeader, parsedUrl.toString()).toString();
      } catch {
        throw new Error('Malformed redirect Location header');
      }
      const nextParsed = new URL(nextUrl);

      // Strip sensitive custom headers if redirecting to a different origin
      if (nextParsed.origin !== parsedUrl.origin && currentHeaders) {
        const cleaned: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          if (k.toLowerCase() === 'authorization') continue;
          cleaned[k] = v;
        }
        currentHeaders = cleaned;
      }

      // RFC redirect method conversion: 301/302/303 downgrade non-GET/HEAD to GET and drop body
      if (
        (statusCode === 303 && currentMethod !== 'HEAD') ||
        ((statusCode === 301 || statusCode === 302) &&
          currentMethod !== 'GET' &&
          currentMethod !== 'HEAD')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
        if (currentHeaders) {
          const cleaned: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            if (k.toLowerCase() === 'content-type') continue;
            cleaned[k] = v;
          }
          currentHeaders = cleaned;
        }
      }

      redirects += 1;
      currentUrl = nextUrl;
      continue;
    }

    return {
      finalUrl: parsedUrl.toString(),
      method: currentMethod,
      req,
      res,
      headers: normalizeResponseHeaders(res.headers),
    };
  }
}

export async function fetchWithSsrfGuard(
  initialUrl: string,
  options: SsrfFetchOptions
): Promise<SsrfFetchResponse> {
  const { finalUrl, method, req, res, headers } = await executePinnedWithRedirects(initialUrl, options);
  const statusCode = res.statusCode ?? 0;
  const statusText = res.statusMessage || '';
  const contentType = headers['content-type'] || 'application/octet-stream';

  let body: Buffer;
  if (method === 'HEAD' || NO_BODY_STATUSES.has(statusCode)) {
    res.resume();
    body = Buffer.alloc(0);
  } else {
    const contentLengthHeader = headers['content-length'];
    if (contentLengthHeader) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        res.destroy();
        throw new ResponseTooLargeError(`Declared Content-Length ${declared} exceeds limit`);
      }
    }
    const { stream } = createDecompressedStream(res, options.maxBytes, Boolean(options.preserveEncoding));
    body = await readStreamToBuffer(stream, res, req, options.signal);
  }

  return {
    finalUrl,
    statusCode,
    statusText,
    contentType,
    headers,
    body,
  };
}

/**
 * Streaming variant of fetchWithSsrfGuard for large assets, media, downloads,
 * binary fetch responses, and EventSource streams without full-response buffering.
 */
export async function fetchStreamWithSsrfGuard(
  initialUrl: string,
  options: SsrfFetchOptions
): Promise<SsrfStreamResponse> {
  const { finalUrl, method, req, res, headers } = await executePinnedWithRedirects(
    initialUrl,
    options
  );
  const statusCode = res.statusCode ?? 0;
  const statusText = res.statusMessage || '';
  const contentType = headers['content-type'] || 'application/octet-stream';

  if (method === 'HEAD' || NO_BODY_STATUSES.has(statusCode)) {
    res.resume();
    const empty = new PassThrough();
    empty.end();
    return {
      finalUrl,
      statusCode,
      statusText,
      contentType,
      headers,
      stream: empty,
      decompressed: false,
      abort: () => {
        req.destroy();
        empty.destroy();
      },
    };
  }

  const contentLengthHeader = headers['content-length'];
  if (contentLengthHeader && !options.isStreamingEvent) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      res.destroy();
      req.destroy();
      throw new ResponseTooLargeError(`Declared Content-Length ${declared} exceeds limit`);
    }
  }

  const { stream, decompressed, cleanup } = createDecompressedStream(
    res,
    options.maxBytes,
    Boolean(options.preserveEncoding)
  );

  let streamEnded = false;
  stream.once('end', () => {
    streamEnded = true;
  });

  const abort = () => {
    cleanup();
    if (!streamEnded) {
      req.destroy();
    }
  };

  if (options.signal) {
    options.signal.addEventListener('abort', abort, { once: true });
  }

  return {
    finalUrl,
    statusCode,
    statusText,
    contentType,
    headers,
    stream,
    decompressed,
    abort,
  };
}
