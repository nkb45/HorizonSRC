import { load as loadHtml } from 'cheerio';
import express, { Router } from 'express';
import { type AppConfig, config as defaultConfig } from '../config.ts';
import { fetchWithSsrfGuard, FetchTimeoutError } from '../security/ssrfFetcher.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import { logger } from '../utils/logger.ts';
import { extractRequestHost, isProxyOriginRequest } from '../vbrowserPlus/originHelper.ts';
import { SlidingWindowRateLimiter } from '../vbrowserPlus/wispAuth.ts';

export type SearchCategory = 'general' | 'news' | 'images' | 'videos';
export type SearchLang = 'auto' | 'ja' | 'en';

export interface SearchResultItem {
  title: string;
  url: string;
  displayHost: string;
  displayPath: string;
  snippet: string;
  engines: string[];
  publishedDate: string | null;
  imgSrc: string | null;
  thumbnailSrc: string | null;
  resolution: string | null;
  duration: string | null;
  author: string | null;
}

export interface SearchInfobox {
  title: string;
  content: string;
  url: string | null;
}

export interface SearchPayload {
  ok: true;
  query: string;
  page: number;
  category: SearchCategory;
  lang: SearchLang;
  results: SearchResultItem[];
  suggestions: string[];
  answers: string[];
  infobox: SearchInfobox | null;
  hasMore: boolean;
  instance: string;
}

const DEFAULT_SEARXNG_INSTANCES = [
  'https://searxng.world',
  'https://priv.au',
  'https://paulgo.io',
  'https://search.inetol.net',
  'https://searx.be',
];

const MAX_QUERY_LENGTH = 300;
const MAX_RESULTS = 25;
const MAX_SUGGESTIONS = 8;
const MAX_ANSWERS = 3;
const MAX_PAGE = 10;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 100;

interface CacheEntry {
  payload: SearchPayload;
  expiresAt: number;
}

const searchCache = new Map<string, CacheEntry>();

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

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeResultUrl(raw: unknown): { url: string; displayHost: string; displayPath: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }

  const displayHost = parsed.hostname.replace(/^www\./i, '');
  let decodedPath = parsed.pathname || '';
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // keep raw path if percent-encoding is malformed
  }
  const cleanPath = decodedPath.replace(/[\x00-\x1f\x7f]/g, '').replace(/\/+$/, '');
  const displayPath = cleanPath.length > 64 ? `${cleanPath.slice(0, 61)}...` : cleanPath;

  return {
    url: parsed.toString(),
    displayHost,
    displayPath,
  };
}

function sanitizeMediaUrl(raw: unknown, baseUrl?: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  return parsed.toString();
}

function formatDurationValue(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const total = Math.floor(raw);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }
  if (typeof raw === 'string') {
    const cleaned = cleanText(raw, 24);
    return cleaned || null;
  }
  return null;
}

function hasMediaPreview(payload: SearchPayload): boolean {
  return payload.results.some((r) => Boolean(r.imgSrc || r.thumbnailSrc));
}

function buildInstanceList(appConfig: AppConfig): string[] {
  const candidates: string[] = [];
  if (appConfig.searxngBaseUrl) {
    candidates.push(appConfig.searxngBaseUrl);
  }
  if (appConfig.searxngInstances.length > 0) {
    candidates.push(...appConfig.searxngInstances);
  } else {
    candidates.push(...DEFAULT_SEARXNG_INSTANCES);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // skip invalid configured instance
    }
  }
  return out;
}

function buildSearxngQueryUrl(
  baseUrl: string,
  query: string,
  page: number,
  category: SearchCategory,
  lang: SearchLang,
  format: 'json' | 'html'
): string {
  const parsed = new URL(`${baseUrl}/search`);
  parsed.searchParams.set('q', query);
  parsed.searchParams.set('categories', category);
  parsed.searchParams.set('pageno', String(page));
  parsed.searchParams.set('safesearch', '0');
  if (lang === 'ja') {
    parsed.searchParams.set('language', 'ja');
  } else if (lang === 'en') {
    parsed.searchParams.set('language', 'en');
  }
  if (format === 'json') {
    parsed.searchParams.set('format', 'json');
  }
  return parsed.toString();
}

function normalizeJsonPayload(
  rawJson: Record<string, unknown>,
  instanceHost: string,
  query: string,
  page: number,
  category: SearchCategory,
  lang: SearchLang
): SearchPayload | null {
  const rawResults = rawJson.results;
  if (!Array.isArray(rawResults)) {
    return null;
  }

  const seenUrls = new Set<string>();
  const results: SearchResultItem[] = [];

  for (const entry of rawResults) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const safeUrl = sanitizeResultUrl(item.url);
    if (!safeUrl || seenUrls.has(safeUrl.url)) continue;

    const title = cleanText(item.title, 200) || safeUrl.displayHost;
    const snippet = cleanText(item.content, 400);
    const enginesRaw = Array.isArray(item.engines)
      ? item.engines
      : typeof item.engine === 'string'
        ? [item.engine]
        : [];
    const engines = Array.from(
      new Set(
        enginesRaw
          .map((e) => cleanText(e, 32).toLowerCase())
          .filter((e) => e.length > 0)
      )
    ).slice(0, 4);

    const publishedDate =
      typeof item.publishedDate === 'string' && item.publishedDate.trim()
        ? cleanText(item.publishedDate, 40) || null
        : null;

    const imgSrc = sanitizeMediaUrl(item.img_src);
    const thumbnailSrc =
      sanitizeMediaUrl(item.thumbnail_src) || sanitizeMediaUrl(item.thumbnail) || null;
    const resolution = cleanText(item.resolution, 32) || null;
    const duration = formatDurationValue(item.length ?? item.duration);
    const author = cleanText(item.author, 64) || null;

    seenUrls.add(safeUrl.url);
    results.push({
      title,
      url: safeUrl.url,
      displayHost: safeUrl.displayHost,
      displayPath: safeUrl.displayPath,
      snippet,
      engines,
      publishedDate,
      imgSrc,
      thumbnailSrc,
      resolution,
      duration,
      author,
    });
    if (results.length >= MAX_RESULTS) break;
  }

  const suggestionsRaw = Array.isArray(rawJson.suggestions) ? rawJson.suggestions : [];
  const suggestions = Array.from(
    new Set(
      suggestionsRaw
        .map((s) => cleanText(s, 120))
        .filter((s) => s.length > 0 && s.toLowerCase() !== query.toLowerCase())
    )
  ).slice(0, MAX_SUGGESTIONS);

  const answersRaw = Array.isArray(rawJson.answers) ? rawJson.answers : [];
  const answers = answersRaw
    .map((a) => {
      if (typeof a === 'string') return cleanText(a, 320);
      if (a && typeof a === 'object' && 'answer' in a) {
        return cleanText((a as { answer?: unknown }).answer, 320);
      }
      return '';
    })
    .filter((a) => a.length > 0)
    .slice(0, MAX_ANSWERS);

  let infobox: SearchInfobox | null = null;
  if (Array.isArray(rawJson.infoboxes) && rawJson.infoboxes.length > 0) {
    const first = rawJson.infoboxes[0] as Record<string, unknown> | null;
    if (first && typeof first === 'object') {
      const title = cleanText(first.infobox, 120);
      const content = cleanText(first.content, 480);
      let url: string | null = null;
      if (Array.isArray(first.urls) && first.urls.length > 0) {
        const firstUrlObj = first.urls[0] as Record<string, unknown> | null;
        const safe = sanitizeResultUrl(firstUrlObj?.url);
        url = safe?.url ?? null;
      }
      if (title && (content || url)) {
        infobox = { title, content, url };
      }
    }
  }

  return {
    ok: true,
    query,
    page,
    category,
    lang,
    results,
    suggestions,
    answers,
    infobox,
    hasMore: rawResults.length >= 8 && page < MAX_PAGE,
    instance: instanceHost,
  };
}

function parseSearxngHtmlResults(
  html: string,
  instanceHost: string,
  query: string,
  page: number,
  category: SearchCategory,
  lang: SearchLang
): SearchPayload | null {
  const $ = loadHtml(html);
  const articles = $('article.result');
  if (articles.length === 0) {
    return null;
  }

  const seenUrls = new Set<string>();
  const results: SearchResultItem[] = [];

  articles.each((_idx, el) => {
    if (results.length >= MAX_RESULTS) return false;
    const node = $(el);
    const linkEl = node.find('h3 a, h4 a, a.url_header').first();
    const rawHref = linkEl.attr('href');
    const safeUrl = sanitizeResultUrl(rawHref);
    if (!safeUrl || seenUrls.has(safeUrl.url)) return;

    const title = cleanText(linkEl.text(), 200) || safeUrl.displayHost;
    const snippet = cleanText(node.find('p.content').first().text(), 400);
    const engines: string[] = [];
    node.find('.engines span').each((_i, span) => {
      const name = cleanText($(span).text(), 32).toLowerCase();
      if (name && !engines.includes(name) && engines.length < 4) {
        engines.push(name);
      }
    });
    const rawDate = node.find('time').first().attr('datetime') || node.find('time').first().text();
    const publishedDate = cleanText(rawDate, 40) || null;

    const imgEl = node.find('img.image_thumbnail, img.thumbnail, img').first();
    const rawThumb = imgEl.attr('data-src') || imgEl.attr('src');
    const instanceOrigin = `https://${instanceHost}`;
    const thumbnailSrc = sanitizeMediaUrl(rawThumb, instanceOrigin);
    const rawFullImg = node.find('a.result-images-source, a').first().attr('data-img-src');
    const imgSrc = sanitizeMediaUrl(rawFullImg, instanceOrigin) || (category === 'images' ? thumbnailSrc : null);
    const duration = formatDurationValue(node.find('.length, .duration').first().text());
    const resolution = cleanText(node.find('.resolution, .img_resolution').first().text(), 32) || null;
    const author = cleanText(node.find('.author').first().text(), 64) || null;

    seenUrls.add(safeUrl.url);
    results.push({
      title,
      url: safeUrl.url,
      displayHost: safeUrl.displayHost,
      displayPath: safeUrl.displayPath,
      snippet,
      engines,
      publishedDate,
      imgSrc,
      thumbnailSrc,
      resolution,
      duration,
      author,
    });
    return undefined;
  });

  if (results.length === 0) {
    return null;
  }

  const suggestions: string[] = [];
  $('.suggestions button, .suggestions a, #suggestions .suggestion').each((_i, el) => {
    const text = cleanText($(el).text(), 120);
    if (text && text.toLowerCase() !== query.toLowerCase() && !suggestions.includes(text)) {
      suggestions.push(text);
    }
  });

  return {
    ok: true,
    query,
    page,
    category,
    lang,
    results,
    suggestions: suggestions.slice(0, MAX_SUGGESTIONS),
    answers: [],
    infobox: null,
    hasMore: results.length >= 8 && page < MAX_PAGE,
    instance: instanceHost,
  };
}

function getCacheKey(query: string, page: number, category: SearchCategory, lang: SearchLang): string {
  return `${category}:${lang}:${page}:${query.toLowerCase()}`;
}

function getCached(key: string): SearchPayload | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    searchCache.delete(key);
    return null;
  }
  searchCache.delete(key);
  searchCache.set(key, entry);
  return entry.payload;
}

function setCached(key: string, payload: SearchPayload): void {
  if (searchCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = searchCache.keys().next().value;
    if (oldest) searchCache.delete(oldest);
  }
  searchCache.set(key, {
    payload,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

export function clearSearchCache(): void {
  searchCache.clear();
}

export interface SearchRouterDeps {
  appConfig?: AppConfig;
}

export function createSearchRouter(deps: SearchRouterDeps = {}): Router {
  const router = Router();
  const appConfig = deps.appConfig ?? defaultConfig;
  const rateLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
  });

  router.get('/', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Origin');

    if (isProxyOriginRequest(req, appConfig) || !isStrictSameOrigin(req)) {
      res.status(403).json({
        ok: false,
        code: 'ORIGIN_DENIED',
        error: 'Cross-origin search access is forbidden.',
      });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = rateLimiter.consume(clientIp);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: 'Too many search requests. Please wait a moment and try again.',
      });
      return;
    }

    const rawQ = typeof req.query.q === 'string' ? req.query.q : '';
    const query = rawQ.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!query) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_QUERY',
        error: 'Enter a search query.',
      });
      return;
    }
    if (query.length > MAX_QUERY_LENGTH) {
      res.status(400).json({
        ok: false,
        code: 'QUERY_TOO_LONG',
        error: `Search query must be ${MAX_QUERY_LENGTH} characters or fewer.`,
      });
      return;
    }

    const rawPage = typeof req.query.page === 'string' ? Number.parseInt(req.query.page, 10) : 1;
    const page = Number.isInteger(rawPage) && rawPage >= 1 && rawPage <= MAX_PAGE ? rawPage : 1;

    const rawCategory = typeof req.query.category === 'string' ? req.query.category.toLowerCase() : 'general';
    const category: SearchCategory =
      rawCategory === 'news' || rawCategory === 'images' || rawCategory === 'videos'
        ? rawCategory
        : 'general';

    const rawLang = typeof req.query.lang === 'string' ? req.query.lang.toLowerCase() : 'auto';
    const lang: SearchLang = rawLang === 'en' || rawLang === 'ja' ? rawLang : 'auto';

    const cacheKey = getCacheKey(query, page, category, lang);
    const cached = getCached(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const instances = buildInstanceList(appConfig);
    if (instances.length === 0) {
      res.status(503).json({
        ok: false,
        code: 'NO_SEARCH_INSTANCE',
        error: 'Search service is not configured.',
      });
      return;
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.once('close', onClose);

    try {
      let lastReason = 'SearXNG returned no usable results.';
      let fallbackPayload: SearchPayload | null = null;
      const prefersMedia = category === 'images' || category === 'videos';

      for (const baseUrl of instances) {
        if (abortController.signal.aborted) {
          return;
        }
        const instanceHost = new URL(baseUrl).host;
        const jsonUrl = buildSearxngQueryUrl(baseUrl, query, page, category, lang, 'json');

        try {
          const response = await fetchWithSsrfGuard(jsonUrl, {
            timeoutMs: appConfig.searxngTimeoutMs,
            maxBytes: MAX_RESPONSE_BYTES,
            maxRedirects: 2,
            allowedPorts: appConfig.allowedPorts,
            signal: abortController.signal,
            headers: {
              Accept: 'application/json,text/html;q=0.8',
              'User-Agent': 'Mozilla/5.0 (compatible; HorizonSRC/1.0)',
              'Accept-Language': lang === 'en' ? 'en-US,en;q=0.9' : 'ja,en-US;q=0.8,en;q=0.6',
            },
          });

          if (response.statusCode === 200) {
            const text = response.body.toString('utf8');
            const lowerType = response.contentType.toLowerCase();

            if (lowerType.includes('json') || text.trimStart().startsWith('{')) {
              let parsedJson: unknown;
              try {
                parsedJson = JSON.parse(text);
              } catch {
                parsedJson = null;
              }
              if (parsedJson && typeof parsedJson === 'object') {
                const payload = normalizeJsonPayload(
                  parsedJson as Record<string, unknown>,
                  instanceHost,
                  query,
                  page,
                  category,
                  lang
                );
                if (payload && (payload.results.length > 0 || payload.answers.length > 0 || payload.infobox)) {
                  if (prefersMedia && !hasMediaPreview(payload)) {
                    if (!fallbackPayload) fallbackPayload = payload;
                    lastReason = `${instanceHost} returned no media thumbnails for ${category}.`;
                    continue;
                  }
                  setCached(cacheKey, payload);
                  res.json(payload);
                  return;
                }
                if (payload) {
                  lastReason = `${instanceHost} returned 0 results.`;
                  continue;
                }
              }
            }

            if (lowerType.includes('html') || text.includes('class="result')) {
              const htmlPayload = parseSearxngHtmlResults(
                text,
                instanceHost,
                query,
                page,
                category,
                lang
              );
              if (htmlPayload) {
                if (prefersMedia && !hasMediaPreview(htmlPayload)) {
                  if (!fallbackPayload) fallbackPayload = htmlPayload;
                  lastReason = `${instanceHost} returned no HTML media thumbnails for ${category}.`;
                  continue;
                }
                setCached(cacheKey, htmlPayload);
                res.json(htmlPayload);
                return;
              }
            }

            lastReason = `${instanceHost} did not return SearXNG results.`;
          } else {
            lastReason = `${instanceHost} responded with HTTP ${response.statusCode}.`;
          }
        } catch (err) {
          if (abortController.signal.aborted) {
            return;
          }
          if (err instanceof SsrfBlockedError || err instanceof FetchTimeoutError) {
            lastReason = `${instanceHost}: ${err.message}`;
          } else {
            lastReason = err instanceof Error ? err.message : 'Network error';
          }
          logger.warn('search.instance_failed', {
            instance: instanceHost,
            reason: lastReason,
          });
        }
      }

      if (fallbackPayload) {
        setCached(cacheKey, fallbackPayload);
        res.json(fallbackPayload);
        return;
      }

      logger.warn('search.all_instances_failed', {
        queryLength: query.length,
        page,
        category,
        lastReason,
      });

      res.status(502).json({
        ok: false,
        code: 'SEARCH_UNAVAILABLE',
        error: 'Unable to retrieve search results. Please try again later.',
      });
    } finally {
      res.removeListener('close', onClose);
    }
  });

  return router;
}
