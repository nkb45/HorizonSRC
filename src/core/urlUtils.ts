export interface ClientUrlValidationResult {
  ok: true;
  normalizedUrl: string;
}

export interface ClientUrlValidationError {
  ok: false;
  reason: string;
}

const BLOCKED_LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '169.254.169.254',
  'metadata.google.internal',
]);

export function normalizeAndValidateClientUrl(
  rawInput: string
): ClientUrlValidationResult | ClientUrlValidationError {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Enter a URL.' };
  }

  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, reason: 'Invalid characters.' };
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    lower.startsWith('ftp:') ||
    lower.startsWith('about:') ||
    lower.startsWith('blob:')
  ) {
    return { ok: false, reason: 'Unsupported protocol.' };
  }

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'Invalid URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'HTTP or HTTPS only.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL credentials are not allowed.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    BLOCKED_LOCAL_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, reason: 'Internal addresses are blocked.' };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export interface ClientSearchResolutionResult {
  ok: true;
  normalizedUrl: string;
  isSearch: true;
  query: string;
}

export const SEARCH_URL_PREFIX = 'horizon://search';

export type SearchUrlCategory = 'general' | 'news' | 'images' | 'videos';
export type SearchUrlLang = 'auto' | 'ja' | 'en';

export interface ParsedSearchUrl {
  query: string;
  page: number;
  category: SearchUrlCategory;
  lang: SearchUrlLang;
}

export function buildSearchUrl(
  query: string,
  opts: { page?: number; category?: SearchUrlCategory; lang?: SearchUrlLang } = {}
): string {
  const params = new URLSearchParams();
  params.set('q', query.trim());
  if (opts.page && opts.page > 1) {
    params.set('page', String(Math.min(10, Math.max(1, Math.floor(opts.page)))));
  }
  if (opts.category && opts.category !== 'general') {
    params.set('category', opts.category);
  }
  if (opts.lang && opts.lang !== 'auto') {
    params.set('lang', opts.lang);
  }
  return `${SEARCH_URL_PREFIX}?${params.toString()}`;
}

export function isSearchUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return raw.startsWith(`${SEARCH_URL_PREFIX}?`) || raw === SEARCH_URL_PREFIX;
}

export function parseSearchUrl(raw: string | null | undefined): ParsedSearchUrl | null {
  if (!raw || !isSearchUrl(raw)) return null;
  const qIndex = raw.indexOf('?');
  const search = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const params = new URLSearchParams(search);
  const query = (params.get('q') || '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!query) return null;
  const rawPage = Number.parseInt(params.get('page') || '1', 10);
  const page = Number.isInteger(rawPage) && rawPage >= 1 && rawPage <= 10 ? rawPage : 1;
  const rawCategory = (params.get('category') || 'general').toLowerCase();
  const category: SearchUrlCategory =
    rawCategory === 'news' || rawCategory === 'images' || rawCategory === 'videos'
      ? rawCategory
      : 'general';
  const rawLang = (params.get('lang') || 'auto').toLowerCase();
  const lang: SearchUrlLang = rawLang === 'en' || rawLang === 'ja' ? rawLang : 'auto';
  return { query, page, category, lang };
}

function isBlockedHostCandidate(hostPort: string): boolean {
  const host = hostPort
    .toLowerCase()
    .replace(/^\[|\](:\d+)?$/g, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
  if (!host) return false;
  return (
    BLOCKED_LOCAL_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  );
}

function looksLikeUrl(trimmed: string): boolean {
  if (/\s/.test(trimmed)) return false;

  const firstSegment = trimmed.split(/[/?#]/, 1)[0] || '';
  if (!firstSegment) return false;

  // IPv4 literal (with optional port)
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(firstSegment)) {
    return true;
  }

  // IPv6 bracket literal (with optional port)
  if (/^\[[0-9a-fA-F:]+\](?::\d+)?$/.test(firstSegment)) {
    return true;
  }

  // Blocked local/internal hosts should still be validated and rejected
  if (isBlockedHostCandidate(firstSegment)) {
    return true;
  }

  // Domain name with valid TLD (ASCII letters or punycode) and optional port
  const hostOnly = firstSegment.replace(/:\d+$/, '').replace(/\.+$/, '');
  if (/^(?:[a-zA-Z0-9-]+\.)+(?:[a-zA-Z]{2,63}|xn--[a-zA-Z0-9-]+)$/.test(hostOnly)) {
    return true;
  }

  // Hostname with explicit port (e.g. myhost:8080)
  if (/^[a-zA-Z0-9-]+:\d{1,5}$/.test(firstSegment)) {
    return true;
  }

  return false;
}

export function resolveInputToUrlOrSearch(
  rawInput: string
): (ClientUrlValidationResult & { isSearch?: false }) | ClientSearchResolutionResult | ClientUrlValidationError {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Enter a URL or search query.' };
  }

  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, reason: 'Invalid characters.' };
  }

  if (isSearchUrl(trimmed)) {
    const parsed = parseSearchUrl(trimmed);
    if (!parsed) {
      return { ok: false, reason: 'Enter a search query.' };
    }
    return {
      ok: true,
      normalizedUrl: buildSearchUrl(parsed.query, parsed),
      isSearch: true,
      query: parsed.query,
    };
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    lower.startsWith('ftp:') ||
    lower.startsWith('about:') ||
    lower.startsWith('blob:')
  ) {
    return normalizeAndValidateClientUrl(trimmed);
  }

  if (looksLikeUrl(trimmed)) {
    return normalizeAndValidateClientUrl(trimmed);
  }

  return {
    ok: true,
    normalizedUrl: buildSearchUrl(trimmed),
    isSearch: true,
    query: trimmed,
  };
}
