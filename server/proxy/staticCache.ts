import { config } from '../config.ts';

export interface CachedStaticAsset {
  statusCode: number;
  contentType: string;
  body: Buffer;
  contentHash?: string;
  finalUrl?: string;
  etag?: string;
  lastModified?: string;
  expiresAt: number;
  storedAt: number;
}

export const STATIC_CACHE_MAX_ENTRY_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_TTL_MS = 2 * 60 * 1000; // 2 minutes
const MAX_TTL_MS = 5 * 60 * 1000; // 5 minutes

const CACHEABLE_MIME_PREFIXES = [
  'image/',
  'font/',
  'text/css',
  'text/javascript',
  'text/ecmascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/font-',
  'application/vnd.ms-fontobject',
  'application/wasm',
];

export function isCacheablePublicAsset(params: {
  statusCode: number;
  contentType: string;
  headers: Record<string, string>;
  hadRequestCookies: boolean;
  hadAuthorization: boolean;
}): { cacheable: boolean; ttlMs: number } {
  if (params.statusCode !== 200) return { cacheable: false, ttlMs: 0 };
  if (params.hadRequestCookies || params.hadAuthorization) return { cacheable: false, ttlMs: 0 };
  if (params.headers['set-cookie']) return { cacheable: false, ttlMs: 0 };

  const cc = (params.headers['cache-control'] || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('no-cache') || cc.includes('private')) {
    return { cacheable: false, ttlMs: 0 };
  }

  const mime = params.contentType.split(';')[0].trim().toLowerCase();
  const isStaticMime = CACHEABLE_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
  if (!isStaticMime) return { cacheable: false, ttlMs: 0 };

  let ttlMs = DEFAULT_TTL_MS;
  const maxAgeMatch = cc.match(/max-age\s*=\s*(\d+)/);
  if (maxAgeMatch) {
    const seconds = Number.parseInt(maxAgeMatch[1], 10);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return { cacheable: false, ttlMs: 0 };
    }
    ttlMs = Math.min(seconds * 1000, MAX_TTL_MS);
  }

  return { cacheable: true, ttlMs };
}

export class StaticAssetCache {
  private readonly maxBytes: number;
  private readonly entries = new Map<string, CachedStaticAsset>();
  private currentBytes = 0;

  constructor(maxBytes: number = config.staticCacheMaxBytes) {
    this.maxBytes = maxBytes;
  }

  get(key: string, now: number = Date.now()): CachedStaticAsset | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      this.currentBytes -= entry.body.length;
      return null;
    }
    // LRU touch
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(
    key: string,
    value: Omit<CachedStaticAsset, 'expiresAt' | 'storedAt'>,
    ttlMs: number,
    now: number = Date.now()
  ): void {
    if (value.body.length === 0 || value.body.length > STATIC_CACHE_MAX_ENTRY_BYTES) return;
    if (value.body.length > this.maxBytes) return;

    const existing = this.entries.get(key);
    if (existing) {
      this.currentBytes -= existing.body.length;
      this.entries.delete(key);
    }

    while (this.currentBytes + value.body.length > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.currentBytes -= oldest.body.length;
    }

    this.entries.set(key, {
      ...value,
      expiresAt: now + Math.max(1_000, Math.min(ttlMs, MAX_TTL_MS)),
      storedAt: now,
    });
    this.currentBytes += value.body.length;
  }

  get sizeBytes(): number {
    return this.currentBytes;
  }

  get entryCount(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}

export const staticAssetCache = new StaticAssetCache();
