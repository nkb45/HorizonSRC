import crypto from 'node:crypto';

export type DiagnosticKind = 'page' | 'form' | 'asset' | 'fetch' | 'events' | 'ws' | 'resolve' | 'download';

export interface ProxyDiagnosticEntry {
  id: number;
  ts: string;
  sessionHash: string;
  kind: DiagnosticKind;
  method: string;
  originalUrl: string;
  proxiedUrl: string;
  statusCode: number;
  contentType: string;
  durationMs: number;
  bytes: number;
  streamed: boolean;
  ok: boolean;
  errorType?: string;
}

export interface RecordDiagnosticInput {
  sessionId?: string;
  kind: DiagnosticKind;
  method: string;
  originalUrl?: string;
  proxiedUrl?: string;
  statusCode: number;
  contentType?: string;
  durationMs: number;
  bytes?: number;
  streamed?: boolean;
  ok: boolean;
  errorType?: string;
}

const SENSITIVE_PARAM_PATTERN =
  /^(sid|bsid|u|token|access_token|id_token|refresh_token|key|api_key|apikey|secret|password|pass|pwd|auth|authorization|cookie|csrf|code|sig|signature|session)$/i;

const MAX_DIAGNOSTIC_ENTRIES = 200;

function hashSessionId(sessionId: string | undefined): string {
  if (!sessionId) return 'anon';
  return crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

/**
 * Strips sensitive query parameters and credentials before recording a URL in diagnostics.
 */
export function sanitizeUrlForDiagnostics(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Handle relative proxy paths such as /browser/asset?bsid=...&u=...
  if (trimmed.startsWith('/')) {
    try {
      const fake = new URL(trimmed, 'http://horizon.local');
      for (const key of Array.from(fake.searchParams.keys())) {
        if (SENSITIVE_PARAM_PATTERN.test(key)) {
          fake.searchParams.set(key, '[REDACTED]');
        }
      }
      return `${fake.pathname}${fake.search}`;
    } catch {
      return trimmed.split('?')[0];
    }
  }

  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_PARAM_PATTERN.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    const out = `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
    return out.length > 260 ? `${out.slice(0, 257)}...` : out;
  } catch {
    return '[INVALID_URL]';
  }
}

class ProxyDiagnosticsStore {
  private entries: ProxyDiagnosticEntry[] = [];
  private nextId = 1;
  private totalRequests = 0;
  private failedRequests = 0;
  private cacheHits = 0;
  private activeHttpRequests = 0;
  private activeStreams = 0;
  private activeSse = 0;
  private activeWs = 0;

  record(input: RecordDiagnosticInput): ProxyDiagnosticEntry {
    this.totalRequests += 1;
    if (!input.ok) this.failedRequests += 1;

    const entry: ProxyDiagnosticEntry = {
      id: this.nextId++,
      ts: new Date().toISOString(),
      sessionHash: hashSessionId(input.sessionId),
      kind: input.kind,
      method: input.method.toUpperCase().slice(0, 12),
      originalUrl: sanitizeUrlForDiagnostics(input.originalUrl),
      proxiedUrl: sanitizeUrlForDiagnostics(input.proxiedUrl),
      statusCode: input.statusCode,
      contentType: (input.contentType || '').split(';')[0].trim().slice(0, 80),
      durationMs: Math.max(0, Math.round(input.durationMs)),
      bytes: Math.max(0, Math.round(input.bytes ?? 0)),
      streamed: Boolean(input.streamed),
      ok: input.ok,
      ...(input.errorType ? { errorType: input.errorType.slice(0, 64) } : {}),
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_DIAGNOSTIC_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_DIAGNOSTIC_ENTRIES);
    }
    return entry;
  }

  recordCacheHit(): void {
    this.cacheHits += 1;
  }

  incHttp(): void {
    this.activeHttpRequests += 1;
  }

  decHttp(): void {
    this.activeHttpRequests = Math.max(0, this.activeHttpRequests - 1);
  }

  incStream(): void {
    this.activeStreams += 1;
  }

  decStream(): void {
    this.activeStreams = Math.max(0, this.activeStreams - 1);
  }

  incSse(): void {
    this.activeSse += 1;
  }

  decSse(): void {
    this.activeSse = Math.max(0, this.activeSse - 1);
  }

  incWs(): void {
    this.activeWs += 1;
  }

  decWs(): void {
    this.activeWs = Math.max(0, this.activeWs - 1);
  }

  getEntriesForSession(sessionId: string, limit: number = 100): ProxyDiagnosticEntry[] {
    const targetHash = hashSessionId(sessionId);
    const safeLimit = Math.max(1, Math.min(MAX_DIAGNOSTIC_ENTRIES, limit));
    const filtered = this.entries.filter((e) => e.sessionHash === targetHash);
    return filtered.slice(-safeLimit).reverse();
  }

  getStats() {
    return {
      totalRequests: this.totalRequests,
      failedRequests: this.failedRequests,
      cacheHits: this.cacheHits,
      activeHttpRequests: this.activeHttpRequests,
      activeStreams: this.activeStreams,
      activeSse: this.activeSse,
      activeWs: this.activeWs,
      bufferedEntries: this.entries.length,
    };
  }

  clear(): void {
    this.entries = [];
    this.totalRequests = 0;
    this.failedRequests = 0;
    this.cacheHits = 0;
  }
}

export const proxyDiagnostics = new ProxyDiagnosticsStore();
