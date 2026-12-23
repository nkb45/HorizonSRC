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

export const YAHOO_SEARCH_PREFIX = 'https://search.yahoo.co.jp/search?p=';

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
): ClientUrlValidationResult | ClientUrlValidationError {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Enter a URL or search query.' };
  }

  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, reason: 'Invalid characters.' };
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

  const searchUrl = `${YAHOO_SEARCH_PREFIX}${encodeURIComponent(trimmed)}`;
  return normalizeAndValidateClientUrl(searchUrl);
}
