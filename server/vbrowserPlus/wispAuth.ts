import crypto from 'node:crypto';
import { normalizeOrigin } from './originHelper.ts';

export interface WispTokenPayload {
  jti: string;
  origin: string;
  iat: number;
  exp: number;
}

export interface WispTokenVerificationResult {
  valid: boolean;
  payload?: WispTokenPayload;
  reason?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxKeys: number;

  constructor(options: { windowMs?: number; maxRequests: number; maxKeys?: number }) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxRequests = Math.max(1, options.maxRequests);
    this.maxKeys = options.maxKeys ?? 5_000;
  }

  consume(key: string, now: number = Date.now()): RateLimitResult {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? now;
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    active.push(now);
    this.buckets.set(key, active);

    if (this.buckets.size > this.maxKeys) {
      for (const [entryKey, timestamps] of this.buckets) {
        const kept = timestamps.filter((ts) => ts > cutoff);
        if (kept.length === 0) {
          this.buckets.delete(entryKey);
        }
        if (this.buckets.size <= this.maxKeys) break;
      }
      if (this.buckets.size > this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey) this.buckets.delete(oldestKey);
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSec: 0,
    };
  }

  clear(): void {
    this.buckets.clear();
  }
}

function deriveSecretKey(rawSecret?: string): Buffer {
  if (rawSecret && rawSecret.trim()) {
    return crypto
      .createHash('sha256')
      .update(`horizonsrc-wisp-token:${rawSecret.trim()}`)
      .digest();
  }
  return crypto.randomBytes(32);
}

export class WispTokenManager {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly maxUsesPerToken: number;
  private readonly usedCounts = new Map<string, { count: number; exp: number }>();

  constructor(options: {
    secret?: string;
    ttlMs?: number;
    maxUsesPerToken?: number;
  } = {}) {
    this.secret = deriveSecretKey(options.secret);
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 180_000);
    this.maxUsesPerToken = Math.max(1, options.maxUsesPerToken ?? 16);
  }

  mintToken(
    proxyOrigin: string,
    now: number = Date.now()
  ): { token: string; expiresAt: number; payload: WispTokenPayload } {
    const normalized = normalizeOrigin(proxyOrigin);
    if (!normalized) {
      throw new Error('Invalid proxy origin for Wisp token');
    }

    const payload: WispTokenPayload = {
      jti: crypto.randomBytes(16).toString('hex'),
      origin: normalized,
      iat: now,
      exp: now + this.ttlMs,
    };

    const payloadEncoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.secret)
      .update(payloadEncoded)
      .digest('base64url');

    this.pruneExpiredUses(now);

    return {
      token: `${payloadEncoded}.${sig}`,
      expiresAt: payload.exp,
      payload,
    };
  }

  verifyToken(
    rawToken: string | undefined | null,
    requestOrigin: string | undefined | null,
    options: { now?: number; consumeUse?: boolean } = {}
  ): WispTokenVerificationResult {
    const now = options.now ?? Date.now();
    const consumeUse = options.consumeUse ?? true;

    if (!rawToken || typeof rawToken !== 'string' || rawToken.length > 1024) {
      return { valid: false, reason: 'Missing or malformed token' };
    }

    const normalizedReqOrigin = normalizeOrigin(requestOrigin);
    if (!normalizedReqOrigin) {
      return { valid: false, reason: 'Missing or invalid Origin header' };
    }

    const dotIdx = rawToken.indexOf('.');
    if (dotIdx <= 0 || dotIdx === rawToken.length - 1 || rawToken.indexOf('.', dotIdx + 1) !== -1) {
      return { valid: false, reason: 'Malformed token structure' };
    }

    const payloadEncoded = rawToken.slice(0, dotIdx);
    const providedSig = rawToken.slice(dotIdx + 1);
    const expectedSig = crypto
      .createHmac('sha256', this.secret)
      .update(payloadEncoded)
      .digest('base64url');

    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: 'Invalid token signature' };
    }

    let parsed: unknown;
    try {
      const jsonStr = Buffer.from(payloadEncoded, 'base64url').toString('utf8');
      parsed = JSON.parse(jsonStr);
    } catch {
      return { valid: false, reason: 'Corrupt token payload' };
    }

    if (!parsed || typeof parsed !== 'object') {
      return { valid: false, reason: 'Invalid token payload object' };
    }

    const record = parsed as Partial<WispTokenPayload>;
    if (
      typeof record.jti !== 'string' ||
      !/^[a-f0-9]{16,64}$/.test(record.jti) ||
      typeof record.origin !== 'string' ||
      typeof record.iat !== 'number' ||
      typeof record.exp !== 'number' ||
      !Number.isFinite(record.iat) ||
      !Number.isFinite(record.exp)
    ) {
      return { valid: false, reason: 'Incomplete token claims' };
    }

    if (now > record.exp) {
      return { valid: false, reason: 'Token expired' };
    }

    if (record.iat > now + 30_000) {
      return { valid: false, reason: 'Token issued in the future' };
    }

    const tokenOrigin = normalizeOrigin(record.origin);
    if (!tokenOrigin || tokenOrigin !== normalizedReqOrigin) {
      return { valid: false, reason: 'Token origin mismatch' };
    }

    this.pruneExpiredUses(now);
    const usage = this.usedCounts.get(record.jti);
    if (usage && usage.count >= this.maxUsesPerToken) {
      return { valid: false, reason: 'Token usage limit exceeded' };
    }

    if (consumeUse) {
      this.usedCounts.set(record.jti, {
        count: (usage?.count ?? 0) + 1,
        exp: record.exp,
      });
    }

    return {
      valid: true,
      payload: {
        jti: record.jti,
        origin: tokenOrigin,
        iat: record.iat,
        exp: record.exp,
      },
    };
  }

  private pruneExpiredUses(now: number): void {
    if (this.usedCounts.size === 0) return;
    for (const [jti, entry] of this.usedCounts) {
      if (now > entry.exp) {
        this.usedCounts.delete(jti);
      }
    }
    while (this.usedCounts.size > 10_000) {
      const oldest = this.usedCounts.keys().next().value;
      if (!oldest) break;
      this.usedCounts.delete(oldest);
    }
  }
}
