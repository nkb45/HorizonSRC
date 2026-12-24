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

function deriveKey(rawSecret: Buffer, purpose: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(purpose)
    .update(':')
    .update(rawSecret)
    .digest();
}

function deriveRootSecret(rawSecret?: string): Buffer {
  if (rawSecret && rawSecret.trim()) {
    return crypto
      .createHash('sha256')
      .update(`horizonsrc-vbp-root:${rawSecret.trim()}`)
      .digest();
  }
  return crypto.randomBytes(32);
}

const WISP_TOKEN_AAD = Buffer.from('horizonsrc-wisp-token-v2', 'utf8');
const FRAME_TOKEN_AAD = Buffer.from('horizonsrc-vbp-frame-v1', 'utf8');
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MIN_FRAME_TOKEN_TTL_MS = 30 * 60 * 1000;

function encryptPayload(key: Buffer, aad: Buffer, payload: Record<string, unknown>): string {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

function decryptPayload(key: Buffer, aad: Buffer, rawToken: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(rawToken)) {
    return null;
  }
  let raw: Buffer;
  try {
    raw = Buffer.from(rawToken, 'base64url');
  } catch {
    return null;
  }
  if (raw.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
    return null;
  }
  const iv = raw.subarray(0, GCM_IV_BYTES);
  const tag = raw.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
  const ciphertext = raw.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface FrameTokenPayload {
  origin: string;
  iat: number;
  exp: number;
}

export interface FrameTokenVerificationResult {
  valid: boolean;
  payload?: FrameTokenPayload;
  reason?: string;
}

export class WispTokenManager {
  private readonly wispKey: Buffer;
  private readonly frameKey: Buffer;
  private readonly ttlMs: number;
  private readonly frameTtlMs: number;
  private readonly maxUsesPerToken: number;
  private readonly usedCounts = new Map<string, { count: number; exp: number }>();

  constructor(options: {
    secret?: string;
    ttlMs?: number;
    frameTtlMs?: number;
    maxUsesPerToken?: number;
  } = {}) {
    const rootSecret = deriveRootSecret(options.secret);
    this.wispKey = deriveKey(rootSecret, 'horizonsrc-wisp-token-enc');
    this.frameKey = deriveKey(rootSecret, 'horizonsrc-vbp-frame-enc');
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 180_000);
    this.frameTtlMs = Math.max(1_000, options.frameTtlMs ?? Math.max(this.ttlMs, MIN_FRAME_TOKEN_TTL_MS));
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

    const token = encryptPayload(this.wispKey, WISP_TOKEN_AAD, { ...payload });

    this.pruneExpiredUses(now);

    return {
      token,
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

    const record = decryptPayload(this.wispKey, WISP_TOKEN_AAD, rawToken);
    if (!record) {
      return { valid: false, reason: 'Invalid or tampered token' };
    }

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

  mintFrameToken(
    mainOrigin: string,
    now: number = Date.now()
  ): { frameToken: string; expiresAt: number; payload: FrameTokenPayload } {
    const normalized = normalizeOrigin(mainOrigin);
    if (!normalized) {
      throw new Error('Invalid main origin for frame token');
    }

    const payload: FrameTokenPayload = {
      origin: normalized,
      iat: now,
      exp: now + this.frameTtlMs,
    };

    return {
      frameToken: encryptPayload(this.frameKey, FRAME_TOKEN_AAD, { ...payload }),
      expiresAt: payload.exp,
      payload,
    };
  }

  verifyFrameToken(
    rawToken: string | undefined | null,
    options: { now?: number } = {}
  ): FrameTokenVerificationResult {
    const now = options.now ?? Date.now();
    if (!rawToken || typeof rawToken !== 'string' || rawToken.length > 1024) {
      return { valid: false, reason: 'Missing or malformed frame token' };
    }

    const record = decryptPayload(this.frameKey, FRAME_TOKEN_AAD, rawToken);
    if (!record) {
      return { valid: false, reason: 'Invalid or tampered frame token' };
    }

    if (
      typeof record.origin !== 'string' ||
      typeof record.iat !== 'number' ||
      typeof record.exp !== 'number' ||
      !Number.isFinite(record.iat) ||
      !Number.isFinite(record.exp)
    ) {
      return { valid: false, reason: 'Incomplete frame token claims' };
    }

    if (now > record.exp) {
      return { valid: false, reason: 'Frame token expired' };
    }

    if (record.iat > now + 30_000) {
      return { valid: false, reason: 'Frame token issued in the future' };
    }

    const tokenOrigin = normalizeOrigin(record.origin);
    if (!tokenOrigin) {
      return { valid: false, reason: 'Invalid frame token origin' };
    }

    return {
      valid: true,
      payload: {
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
