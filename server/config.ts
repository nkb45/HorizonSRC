import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  port: number;
  nodeEnv: string;
  isProduction: boolean;
  requireHttps: boolean;
  sqlitePath: string;
  proxyTimeoutMs: number;
  maxResponseBytes: number;
  maxAssetBytes: number;
  streamMaxBytes: number;
  maxRedirects: number;
  sessionTtlMs: number;
  handshakeTtlMs: number;
  maxConcurrentRequests: number;
  maxWsConnections: number;
  maxWsPerSession: number;
  maxSseConnections: number;
  maxSsePerSession: number;
  staticCacheMaxBytes: number;
  jsRewriteMaxBytes: number;
  allowedPorts: Set<number>;
  proxySecretKey: string | undefined;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseAllowedPorts(raw: string | undefined): Set<number> {
  if (!raw || !raw.trim()) return new Set([80, 443]);
  const ports = raw
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535);
  return ports.length > 0 ? new Set(ports) : new Set([80, 443]);
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const rawDbPath = process.env.SQLITE_PATH || './data/horizonsrc.db';

  return {
    port: parsePositiveInt(process.env.PORT, 3000),
    nodeEnv,
    isProduction: nodeEnv === 'production',
    requireHttps: process.env.REQUIRE_HTTPS === 'true',
    sqlitePath: rawDbPath === ':memory:' ? ':memory:' : path.resolve(process.cwd(), rawDbPath),
    proxyTimeoutMs: parsePositiveInt(process.env.PROXY_TIMEOUT_MS, 10_000),
    maxResponseBytes: parsePositiveInt(process.env.MAX_RESPONSE_BYTES, 5 * 1024 * 1024),
    maxAssetBytes: parsePositiveInt(process.env.MAX_ASSET_BYTES, 10 * 1024 * 1024),
    streamMaxBytes: parsePositiveInt(process.env.STREAM_MAX_BYTES, 64 * 1024 * 1024),
    maxRedirects: parsePositiveInt(process.env.MAX_REDIRECTS, 5),
    sessionTtlMs: parsePositiveInt(process.env.SESSION_TTL_MS, 30 * 60 * 1000),
    handshakeTtlMs: parsePositiveInt(process.env.HANDSHAKE_TTL_MS, 2 * 60 * 1000),
    maxConcurrentRequests: parsePositiveInt(process.env.MAX_CONCURRENT_REQUESTS, 60),
    maxWsConnections: parsePositiveInt(process.env.MAX_WS_CONNECTIONS, 50),
    maxWsPerSession: parsePositiveInt(process.env.MAX_WS_PER_SESSION, 6),
    maxSseConnections: parsePositiveInt(process.env.MAX_SSE_CONNECTIONS, 30),
    maxSsePerSession: parsePositiveInt(process.env.MAX_SSE_PER_SESSION, 4),
    staticCacheMaxBytes: parsePositiveInt(process.env.STATIC_CACHE_MAX_BYTES, 16 * 1024 * 1024),
    jsRewriteMaxBytes: parsePositiveInt(process.env.JS_REWRITE_MAX_BYTES, 1536 * 1024),
    allowedPorts: parseAllowedPorts(process.env.ALLOWED_PORTS),
    proxySecretKey: process.env.PROXY_SECRET_KEY,
  };
}

export const config = loadConfig();
