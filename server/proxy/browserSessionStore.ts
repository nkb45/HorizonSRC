import crypto from 'node:crypto';
import { config } from '../config.ts';
import { decryptUrl, encryptUrl } from '../crypto/aesGcm.ts';
import { SessionCookieJar } from './cookieJar.ts';

const MASTER_HKDF_INFO = Buffer.from('HorizonBrowser-AES256GCM-v1', 'utf8');
const MAX_BROWSER_SESSIONS = 5000;
const MAX_URL_TOKEN_CACHE_ENTRIES = 1000;

export interface BrowserSession {
  sessionId: string;
  aesKey: Buffer;
  cookieJar: SessionCookieJar;
  urlTokenCache: Map<string, string>;
  createdAt: number;
  expiresAt: number;
}

function loadMasterSecret(envSecret: string | undefined): Buffer {
  const trimmed = (envSecret || '').trim();
  if (trimmed) {
    // Support 64-char hex or base64/base64url 32-byte key directly, or derive via SHA-256
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    const asBase64 = Buffer.from(trimmed, 'base64');
    if (asBase64.length === 32) {
      return asBase64;
    }
    return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  }
  // Safe in-memory fallback when PROXY_SECRET_KEY is not yet configured in environment
  return crypto.randomBytes(32);
}

export class BrowserSessionStore {
  private readonly masterSecret: Buffer;
  private readonly sessionTtlMs: number;
  private readonly sessions = new Map<string, BrowserSession>();

  constructor(
    masterSecretRaw: string | undefined = config.proxySecretKey,
    sessionTtlMs: number = config.sessionTtlMs
  ) {
    this.masterSecret = loadMasterSecret(masterSecretRaw);
    this.sessionTtlMs = sessionTtlMs;
    const sweepIntervalMs = Math.min(Math.max(30_000, Math.floor(sessionTtlMs / 4)), 5 * 60 * 1000);
    const timer = setInterval(() => this.pruneExpired(), sweepIntervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  private deriveSessionKey(sessionId: string): Buffer {
    const derived = crypto.hkdfSync(
      'sha256',
      this.masterSecret,
      Buffer.from(sessionId, 'utf8'),
      MASTER_HKDF_INFO,
      32
    );
    return Buffer.from(derived);
  }

  private pruneExpired(now: number = Date.now()): void {
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        session.cookieJar.clear();
        session.urlTokenCache.clear();
        session.aesKey.fill(0);
        this.sessions.delete(id);
      }
    }
  }

  createSession(): BrowserSession {
    const now = Date.now();
    this.pruneExpired(now);

    if (this.sessions.size >= MAX_BROWSER_SESSIONS) {
      const oldestId = this.sessions.keys().next().value;
      if (oldestId) {
        this.deleteSession(oldestId);
      }
    }

    const sessionId = crypto.randomBytes(24).toString('base64url');
    const session: BrowserSession = {
      sessionId,
      aesKey: this.deriveSessionKey(sessionId),
      cookieJar: new SessionCookieJar(),
      urlTokenCache: new Map(),
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  getSession(sessionId: string): BrowserSession | null {
    if (!sessionId || typeof sessionId !== 'string') return null;
    const now = Date.now();
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.expiresAt <= now) {
      session.cookieJar.clear();
      session.urlTokenCache.clear();
      session.aesKey.fill(0);
      this.sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  deleteSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.cookieJar.clear();
      session.urlTokenCache.clear();
      session.aesKey.fill(0);
      this.sessions.delete(sessionId);
    }
  }

  clearCookies(sessionId: string): boolean {
    const session = this.getSession(sessionId);
    if (!session) return false;
    session.cookieJar.clear();
    return true;
  }

  encryptUrlForSession(session: BrowserSession, targetUrl: string): string {
    const cached = session.urlTokenCache.get(targetUrl);
    if (cached !== undefined) {
      session.urlTokenCache.delete(targetUrl);
      session.urlTokenCache.set(targetUrl, cached);
      return cached;
    }
    const token = encryptUrl(session.aesKey, targetUrl, `browser:${session.sessionId}`);
    if (session.urlTokenCache.size >= MAX_URL_TOKEN_CACHE_ENTRIES) {
      const oldest = session.urlTokenCache.keys().next().value;
      if (oldest !== undefined) session.urlTokenCache.delete(oldest);
    }
    session.urlTokenCache.set(targetUrl, token);
    return token;
  }

  decryptUrlForSession(session: BrowserSession, token: string): string {
    return decryptUrl(session.aesKey, token, `browser:${session.sessionId}`);
  }
}

export const browserSessionStore = new BrowserSessionStore();
