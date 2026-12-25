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
  headlessEnabled: boolean;
  headlessDefaultEngine: 'chromium' | 'obscura' | 'lightpanda';
  headlessExecutablePath: string | undefined;
  obscuraExecutablePath: string | undefined;
  obscuraStealth: boolean;
  lightpandaExecutablePath: string | undefined;
  lightpandaCdpPort: number;
  lightpandaCdpMaxConnections: number | undefined;
  headlessNoSandbox: boolean;
  headlessMaxSessions: number;
  headlessMaxTabsPerSession: number;
  headlessIdleTtlMs: number;
  headlessSessionTtlMs: number;
  headlessNavTimeoutMs: number;
  headlessMemoryLimitMb: number;
  headlessBlockHeavyMedia: boolean;
  headlessScreencastQuality: number;
  vbrowserPlusEnabled: boolean;
  vbrowserPlusAllowSameOrigin: boolean;
  mainAppOrigin: string | undefined;
  scramjetProxyOrigin: string | undefined;
  scramjetProxyPort: number;
  wispMaxConnections: number;
  wispMaxConnectionsPerIp: number;
  wispMaxStreamsPerConn: number;
  wispMaxStreamsPerHost: number;
  wispTokenTtlMs: number;
  wispTokenRateLimitPerMin: number;
  wispUpgradeRateLimitPerMin: number;
  wispIdleTimeoutMs: number;
  searxngBaseUrl: string | undefined;
  searxngInstances: string[];
  searxngTimeoutMs: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return fallback;
}

function parseAllowedPorts(raw: string | undefined): Set<number> {
  if (!raw || !raw.trim()) return new Set([80, 443]);
  const ports = raw
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535);
  return ports.length > 0 ? new Set(ports) : new Set([80, 443]);
}

function parsePortOrZero(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return fallback;
  return parsed;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function parseOptionalOrigin(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function parseHeadlessEngine(raw: string | undefined): 'chromium' | 'obscura' | 'lightpanda' {
  const normalized = (raw || '').trim().toLowerCase();
  if (normalized === 'obscura') return 'obscura';
  if (normalized === 'lightpanda') return 'lightpanda';
  return 'chromium';
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';
  const rawDbPath = process.env.SQLITE_PATH || './data/horizonsrc.db';
  const quality = parsePositiveInt(process.env.HEADLESS_SCREENCAST_QUALITY, 68);

  return {
    port: parsePositiveInt(process.env.PORT, 3000),
    nodeEnv,
    isProduction,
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
    headlessEnabled: parseBoolean(process.env.HEADLESS_ENABLED, true),
    headlessDefaultEngine: parseHeadlessEngine(process.env.HEADLESS_DEFAULT_ENGINE),
    headlessExecutablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined,
    obscuraExecutablePath: process.env.OBSCURA_BINARY_PATH?.trim() || undefined,
    obscuraStealth: parseBoolean(process.env.OBSCURA_STEALTH, true),
    lightpandaExecutablePath: process.env.LIGHTPANDA_BINARY_PATH?.trim() || undefined,
    lightpandaCdpPort: parsePortOrZero(process.env.LIGHTPANDA_CDP_PORT, 0),
    lightpandaCdpMaxConnections: parseOptionalPositiveInt(process.env.LIGHTPANDA_CDP_MAX_CONNECTIONS),
    headlessNoSandbox: parseBoolean(process.env.HEADLESS_NO_SANDBOX, false),
    headlessMaxSessions: parsePositiveInt(process.env.HEADLESS_MAX_SESSIONS, 3),
    headlessMaxTabsPerSession: parsePositiveInt(process.env.HEADLESS_MAX_TABS_PER_SESSION, 4),
    headlessIdleTtlMs: parsePositiveInt(process.env.HEADLESS_IDLE_TTL_MS, 5 * 60 * 1000),
    headlessSessionTtlMs: parsePositiveInt(process.env.HEADLESS_SESSION_TTL_MS, 20 * 60 * 1000),
    headlessNavTimeoutMs: parsePositiveInt(process.env.HEADLESS_NAV_TIMEOUT_MS, 25_000),
    headlessMemoryLimitMb: parsePositiveInt(process.env.HEADLESS_MEMORY_LIMIT_MB, 1400),
    headlessBlockHeavyMedia: parseBoolean(process.env.HEADLESS_BLOCK_HEAVY_MEDIA, false),
    headlessScreencastQuality: Math.min(90, Math.max(30, quality)),
    vbrowserPlusEnabled: parseBoolean(process.env.VBROWSER_PLUS_ENABLED, true),
    vbrowserPlusAllowSameOrigin: parseBoolean(process.env.VBROWSER_PLUS_ALLOW_SAME_ORIGIN, false),
    mainAppOrigin: parseOptionalOrigin(process.env.MAIN_APP_ORIGIN),
    scramjetProxyOrigin: parseOptionalOrigin(process.env.SCRAMJET_PROXY_ORIGIN),
    scramjetProxyPort: parsePortOrZero(process.env.SCRAMJET_PROXY_PORT, isProduction ? 0 : 3001),
    wispMaxConnections: parsePositiveInt(process.env.WISP_MAX_CONNECTIONS, 40),
    wispMaxConnectionsPerIp: parsePositiveInt(process.env.WISP_MAX_CONNECTIONS_PER_IP, 8),
    wispMaxStreamsPerConn: parsePositiveInt(process.env.WISP_MAX_STREAMS_PER_CONN, 48),
    wispMaxStreamsPerHost: parsePositiveInt(process.env.WISP_MAX_STREAMS_PER_HOST, 16),
    wispTokenTtlMs: parsePositiveInt(process.env.WISP_TOKEN_TTL_MS, 3 * 60 * 1000),
    wispTokenRateLimitPerMin: parsePositiveInt(process.env.WISP_TOKEN_RATE_LIMIT_PER_MIN, 30),
    wispUpgradeRateLimitPerMin: parsePositiveInt(process.env.WISP_UPGRADE_RATE_LIMIT_PER_MIN, 45),
    wispIdleTimeoutMs: parsePositiveInt(process.env.WISP_IDLE_TIMEOUT_MS, 5 * 60 * 1000),
    searxngBaseUrl: parseOptionalOrigin(process.env.SEARXNG_BASE_URL),
    searxngInstances: (process.env.SEARXNG_INSTANCES || '')
      .split(',')
      .map((part) => parseOptionalOrigin(part))
      .filter((origin): origin is string => Boolean(origin)),
    searxngTimeoutMs: parsePositiveInt(process.env.SEARXNG_TIMEOUT_MS, 8_000),
  };
}

export const config = loadConfig();
