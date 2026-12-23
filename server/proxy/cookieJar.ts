import net from 'node:net';

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: 'strict' | 'lax' | 'none';
  expiresAt: number | null; // null = session cookie
  createdAt: number;
}

const MAX_COOKIES_PER_DOMAIN = 50;
const MAX_TOTAL_COOKIES = 500;
const MAX_COOKIE_LINE_BYTES = 4096;

function normalizeDomain(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function defaultPathForUrl(pathname: string): string {
  if (!pathname || !pathname.startsWith('/')) return '/';
  if (pathname === '/') return '/';
  const lastSlash = pathname.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return pathname.slice(0, lastSlash);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  const reqPath = requestPath || '/';
  if (reqPath === cookiePath) return true;
  if (reqPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith('/')) return true;
    return reqPath.charAt(cookiePath.length) === '/';
  }
  return false;
}

/**
 * RFC 6265 domain-matching rule:
 * Prevents a host from setting cookies for unrelated or parent public domains trivially,
 * and ensures cookies are only sent back to authorized hosts.
 */
function domainMatches(requestHost: string, cookieDomain: string, hostOnly: boolean): boolean {
  const host = normalizeDomain(requestHost);
  const dom = normalizeDomain(cookieDomain);
  if (!host || !dom) return false;
  if (host === dom) return true;
  if (hostOnly) return false;
  if (net.isIP(host) !== 0 || net.isIP(dom) !== 0) return false;
  return host.endsWith(`.${dom}`);
}

function isReasonableCookieDomain(domain: string): boolean {
  // Block single-label / empty domains like "com", "org", or "."
  if (!domain || net.isIP(domain) !== 0) return true;
  const labels = domain.split('.').filter(Boolean);
  return labels.length >= 2;
}

function hasControlChars(str: string): boolean {
  return /[\r\n\0]/.test(str);
}

export class SessionCookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  private makeKey(domain: string, path: string, name: string): string {
    return `${domain}\t${path}\t${name}`;
  }

  private pruneExpired(now: number = Date.now()): void {
    for (const [key, cookie] of this.cookies.entries()) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        this.cookies.delete(key);
      }
    }
  }

  private enforceDomainCap(domain: string): void {
    const domainEntries: Array<[string, StoredCookie]> = [];
    for (const entry of this.cookies.entries()) {
      if (entry[1].domain === domain) {
        domainEntries.push(entry);
      }
    }
    if (domainEntries.length <= MAX_COOKIES_PER_DOMAIN) return;
    domainEntries.sort((a, b) => a[1].createdAt - b[1].createdAt);
    const excess = domainEntries.length - MAX_COOKIES_PER_DOMAIN;
    for (let i = 0; i < excess; i++) {
      this.cookies.delete(domainEntries[i][0]);
    }
  }

  setFromHeaders(
    setCookieHeader: string | string[] | undefined,
    responseUrl: URL,
    now: number = Date.now()
  ): void {
    if (!setCookieHeader) return;
    this.pruneExpired(now);

    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    const responseHost = normalizeDomain(responseUrl.hostname);

    for (const rawLine of list) {
      if (typeof rawLine !== 'string') continue;
      if (rawLine.length === 0 || rawLine.length > MAX_COOKIE_LINE_BYTES) continue;
      if (hasControlChars(rawLine)) continue;

      const parts = rawLine.split(';');
      const nameValuePart = parts.shift();
      if (!nameValuePart) continue;

      const eqIdx = nameValuePart.indexOf('=');
      if (eqIdx <= 0) continue;

      const name = nameValuePart.slice(0, eqIdx).trim();
      const value = nameValuePart.slice(eqIdx + 1).trim();
      if (!name || /[\s;=]/.test(name)) continue;

      let domain = responseHost;
      let hostOnly = true;
      let cookiePath = defaultPathForUrl(responseUrl.pathname);
      let secure = false;
      let httpOnly = false;
      let sameSite: 'strict' | 'lax' | 'none' | undefined;
      let expiresAt: number | null = null;
      let maxAgeProvided = false;

      for (const rawAttr of parts) {
        const trimmed = rawAttr.trim();
        if (!trimmed) continue;
        const attrEq = trimmed.indexOf('=');
        const attrName = (attrEq === -1 ? trimmed : trimmed.slice(0, attrEq)).trim().toLowerCase();
        const attrVal = attrEq === -1 ? '' : trimmed.slice(attrEq + 1).trim();

        if (attrName === 'domain' && attrVal) {
          const candidate = normalizeDomain(attrVal.replace(/^\./, ''));
          if (!isReasonableCookieDomain(candidate)) {
            domain = '';
            break;
          }
          if (domainMatches(responseHost, candidate, false)) {
            domain = candidate;
            hostOnly = false;
          } else {
            // Reject cookie attempting to scope outside response domain
            domain = '';
            break;
          }
        } else if (attrName === 'path' && attrVal.startsWith('/')) {
          cookiePath = attrVal;
        } else if (attrName === 'secure') {
          secure = true;
        } else if (attrName === 'httponly') {
          httpOnly = true;
        } else if (attrName === 'max-age' && attrVal) {
          const seconds = Number.parseInt(attrVal, 10);
          if (Number.isFinite(seconds)) {
            maxAgeProvided = true;
            expiresAt = seconds <= 0 ? now - 1 : now + seconds * 1000;
          }
        } else if (attrName === 'expires' && attrVal && !maxAgeProvided) {
          const parsed = Date.parse(attrVal);
          if (Number.isFinite(parsed)) {
            expiresAt = parsed;
          }
        } else if (attrName === 'samesite' && attrVal) {
          const norm = attrVal.toLowerCase();
          if (norm === 'strict' || norm === 'lax' || norm === 'none') {
            sameSite = norm;
          }
        }
      }

      if (!domain) continue;

      const key = this.makeKey(domain, cookiePath, name);
      if (expiresAt !== null && expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }

      if (!this.cookies.has(key) && this.cookies.size >= MAX_TOTAL_COOKIES) {
        const oldestKey = this.cookies.keys().next().value;
        if (oldestKey) this.cookies.delete(oldestKey);
      }

      this.cookies.set(key, {
        name,
        value,
        domain,
        hostOnly,
        path: cookiePath,
        secure,
        httpOnly,
        ...(sameSite ? { sameSite } : {}),
        expiresAt,
        createdAt: now,
      });

      this.enforceDomainCap(domain);
    }
  }

  getCookieHeader(requestUrl: URL, now: number = Date.now()): string | null {
    this.pruneExpired(now);

    const requestHost = normalizeDomain(requestUrl.hostname);
    const requestPath = requestUrl.pathname || '/';
    const isHttps = requestUrl.protocol === 'https:';

    const matched: StoredCookie[] = [];
    for (const cookie of this.cookies.values()) {
      if (cookie.secure && !isHttps) continue;
      if (!domainMatches(requestHost, cookie.domain, cookie.hostOnly)) continue;
      if (!pathMatches(requestPath, cookie.path)) continue;
      matched.push(cookie);
    }

    if (matched.length === 0) return null;

    // RFC 6265: longer paths first, then earlier creation time
    matched.sort((a, b) => {
      if (b.path.length !== a.path.length) return b.path.length - a.path.length;
      return a.createdAt - b.createdAt;
    });

    return matched.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  count(now: number = Date.now()): number {
    this.pruneExpired(now);
    return this.cookies.size;
  }

  clear(): void {
    this.cookies.clear();
  }
}
