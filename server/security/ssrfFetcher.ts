import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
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
}

export interface SsrfFetchResponse {
  finalUrl: string;
  statusCode: number;
  contentType: string;
  headers: Record<string, string>;
  body: Buffer;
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

const defaultDnsResolver: DnsResolver = (hostname: string) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

export async function resolveAndValidateDns(
  hostname: string,
  dnsResolver: DnsResolver = defaultDnsResolver
): Promise<DnsResolvedTarget> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(bare);
  if (ipVersion === 4 || ipVersion === 6) {
    assertPublicIp(bare);
    return { address: bare, family: ipVersion };
  }

  let records: LookupAddress[];
  try {
    records = await dnsResolver(bare);
  } catch {
    throw new Error(`DNS resolution failed for host`);
  }

  if (!records || records.length === 0) {
    throw new Error('DNS resolution returned no addresses');
  }

  // Validate EVERY resolved IP to thwart split-horizon / mixed-record DNS rebinding
  for (const record of records) {
    assertPublicIp(record.address);
  }

  // Prefer IPv4 when available for broader upstream compatibility
  const preferred = records.find((r) => r.family === 4) ?? records[0];
  return {
    address: preferred.address,
    family: preferred.family === 6 ? 6 : 4,
  };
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

function readBoundedResponse(
  res: http.IncomingMessage,
  maxBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = res.headers['content-length'];
    if (contentLengthHeader) {
      const declared = Number.parseInt(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader,
        10
      );
      if (Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        reject(new ResponseTooLargeError(`Declared Content-Length ${declared} exceeds limit`));
        return;
      }
    }

    const encoding = (res.headers['content-encoding'] || '').toLowerCase().trim();
    const rawLimiter = createByteLimiter(maxBytes);
    const decodedLimiter = createByteLimiter(maxBytes);
    const chunks: Buffer[] = [];
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      res.destroy();
      reject(err);
    };

    let outputStream: NodeJS.ReadableStream;
    if (encoding === 'gzip') {
      const gunzip = zlib.createGunzip();
      res.on('error', fail);
      rawLimiter.on('error', fail);
      gunzip.on('error', fail);
      decodedLimiter.on('error', fail);
      outputStream = res.pipe(rawLimiter).pipe(gunzip).pipe(decodedLimiter);
    } else if (encoding === 'deflate') {
      const inflate = zlib.createInflate();
      res.on('error', fail);
      rawLimiter.on('error', fail);
      inflate.on('error', fail);
      decodedLimiter.on('error', fail);
      outputStream = res.pipe(rawLimiter).pipe(inflate).pipe(decodedLimiter);
    } else if (encoding === 'br') {
      const brotli = zlib.createBrotliDecompress();
      res.on('error', fail);
      rawLimiter.on('error', fail);
      brotli.on('error', fail);
      decodedLimiter.on('error', fail);
      outputStream = res.pipe(rawLimiter).pipe(brotli).pipe(decodedLimiter);
    } else {
      res.on('error', fail);
      rawLimiter.on('error', fail);
      outputStream = res.pipe(rawLimiter);
    }

    outputStream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    outputStream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    outputStream.on('error', fail);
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

function buildSafeUpstreamHeaders(
  targetUrl: URL,
  customHeaders: Record<string, string> | undefined,
  body: Buffer | undefined,
  cookieHeader: string | null
): Record<string, string> {
  const out: Record<string, string> = {
    Host: targetUrl.host,
    'User-Agent': 'HorizonSRC-Proxy/1.0',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/css,image/*,*/*;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    Connection: 'close',
  };

  if (customHeaders) {
    for (const [rawKey, rawVal] of Object.entries(customHeaders)) {
      const lower = rawKey.trim().toLowerCase();
      if (!lower || FORBIDDEN_FORWARD_HEADERS.has(lower)) continue;
      if (lower.startsWith('sec-') || lower.startsWith('x-browser-')) continue;
      if (typeof rawVal !== 'string' || /[\r\n\0]/.test(rawVal)) continue;
      out[rawKey.trim()] = rawVal;
    }
  }

  if (body && body.length > 0) {
    out['Content-Length'] = String(body.length);
  }

  if (cookieHeader) {
    out['Cookie'] = cookieHeader;
  }

  return out;
}

function singlePinnedRequest(
  targetUrl: URL,
  pinned: DnsResolvedTarget,
  timeoutMs: number,
  method: AllowedHttpMethod,
  headers: Record<string, string>,
  body: Buffer | undefined
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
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

    const requestOptions: https.RequestOptions & { autoSelectFamily?: boolean } = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
      port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      timeout: timeoutMs,
      lookup: pinnedLookup as unknown as net.LookupFunction,
      autoSelectFamily: false,
      headers,
      ...(isHttps ? { servername: targetUrl.hostname.replace(/^\[|\]$/g, '') } : {}),
    };

    const req = transport.request(requestOptions, (res) => {
      resolve(res);
    });

    req.on('timeout', () => {
      req.destroy(new FetchTimeoutError(`Upstream request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (body && body.length > 0 && method !== 'GET' && method !== 'HEAD') {
      req.write(body);
    }

    req.end();
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchWithSsrfGuard(
  initialUrl: string,
  options: SsrfFetchOptions
): Promise<SsrfFetchResponse> {
  const deadline = Date.now() + options.timeoutMs;
  let currentUrl = initialUrl;
  let currentMethod: AllowedHttpMethod = options.method ?? 'GET';
  let currentBody: Buffer | undefined = options.body;
  let currentHeaders: Record<string, string> | undefined = options.headers;
  let redirects = 0;

  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new FetchTimeoutError('Request exceeded total timeout deadline');
    }

    const parsedUrl = validateTargetUrl(currentUrl, options.allowedPorts);
    const pinnedTarget = await resolveAndValidateDns(
      parsedUrl.hostname,
      options.dnsResolver
    );

    const cookieHeader = options.cookieJar
      ? options.cookieJar.getCookieHeader(parsedUrl)
      : null;
    const upstreamHeaders = buildSafeUpstreamHeaders(
      parsedUrl,
      currentHeaders,
      currentBody,
      cookieHeader
    );

    const res = await singlePinnedRequest(
      parsedUrl,
      pinnedTarget,
      remainingMs,
      currentMethod,
      upstreamHeaders,
      currentBody
    );
    const statusCode = res.statusCode ?? 0;

    // Store upstream Set-Cookie headers inside the isolated session jar on every hop
    if (options.cookieJar && res.headers['set-cookie']) {
      options.cookieJar.setFromHeaders(res.headers['set-cookie'], parsedUrl);
    }

    if (REDIRECT_STATUSES.has(statusCode)) {
      const locationHeader = res.headers.location;
      res.destroy();

      if (!locationHeader || Array.isArray(locationHeader)) {
        throw new Error('Invalid redirect Location header');
      }
      if (redirects >= options.maxRedirects) {
        throw new SsrfBlockedError(`Exceeded maximum redirect limit (${options.maxRedirects})`);
      }

      const nextUrl = new URL(locationHeader, parsedUrl.toString()).toString();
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

    const body =
      currentMethod === 'HEAD'
        ? (res.destroy(), Buffer.alloc(0))
        : await readBoundedResponse(res, options.maxBytes);

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (typeof v === 'string') {
        normalizedHeaders[k.toLowerCase()] = v;
      } else if (Array.isArray(v)) {
        normalizedHeaders[k.toLowerCase()] = v.join(', ');
      }
    }

    const contentType = normalizedHeaders['content-type'] || 'application/octet-stream';

    return {
      finalUrl: parsedUrl.toString(),
      statusCode,
      contentType,
      headers: normalizedHeaders,
      body,
    };
  }
}
