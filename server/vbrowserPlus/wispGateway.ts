import type http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { server as wisp, type WispSocketConstructor, type WispSocketInterface } from '@mercuryworkshop/wisp-js/server';
import { type AppConfig, config as defaultConfig } from '../config.ts';
import { assertPublicIp, SsrfBlockedError } from '../security/ipGuard.ts';
import {
  type DnsResolvedTarget,
  type DnsResolver,
  resolveAndValidateAllDns,
} from '../security/ssrfFetcher.ts';
import { InvalidTargetUrlError } from '../security/urlValidator.ts';
import { logger } from '../utils/logger.ts';
import { resolveScramjetProxyOrigin } from './originHelper.ts';
import { SlidingWindowRateLimiter, WispTokenManager } from './wispAuth.ts';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.aws.internal',
  '169.254.169.254',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.arpa', '.localdomain'];
const WISP_DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const WISP_MAX_RECV_QUEUE = 128;

export interface WispTargetValidationResult {
  hostname: string;
  port: number;
  targets: DnsResolvedTarget[];
}

export function validateWispHostnameAndPort(rawHostname: string, port: number, allowedPorts: Set<number>): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !allowedPorts.has(port)) {
    throw new InvalidTargetUrlError(`Port ${port} is not permitted for Wisp stream`);
  }

  if (typeof rawHostname !== 'string') {
    throw new InvalidTargetUrlError('Hostname must be a string');
  }

  const trimmed = rawHostname.trim();
  if (!trimmed || trimmed.length > 253 || /[\x00-\x20\x7f]/.test(trimmed)) {
    throw new InvalidTargetUrlError('Invalid target hostname');
  }

  const normalized = trimmed.toLowerCase().replace(/\.+$/, '');
  const bareHost = normalized.replace(/^\[|\]$/g, '');

  if (!bareHost) {
    throw new InvalidTargetUrlError('Missing target hostname');
  }

  if (BLOCKED_HOSTNAMES.has(bareHost) || BLOCKED_HOSTNAMES.has(normalized)) {
    throw new SsrfBlockedError('Access to restricted internal hostname is forbidden');
  }

  for (const suffix of BLOCKED_SUFFIXES) {
    if (bareHost.endsWith(suffix)) {
      throw new SsrfBlockedError('Access to restricted domain suffix is forbidden');
    }
  }

  if (net.isIP(bareHost) !== 0) {
    assertPublicIp(bareHost);
  } else if (!bareHost.includes('.')) {
    throw new SsrfBlockedError('Single-label internal hostnames are not permitted');
  }

  return bareHost;
}

export async function validateAndResolveWispTarget(
  rawHostname: string,
  port: number,
  allowedPorts: Set<number>,
  dnsResolver?: DnsResolver
): Promise<WispTargetValidationResult> {
  const bareHost = validateWispHostnameAndPort(rawHostname, port, allowedPorts);
  const targets = await resolveAndValidateAllDns(bareHost, dnsResolver);
  if (!targets || targets.length === 0) {
    throw new SsrfBlockedError('DNS resolution returned no valid public addresses');
  }
  for (const t of targets) {
    assertPublicIp(t.address);
  }
  return {
    hostname: bareHost,
    port,
    targets,
  };
}

class AsyncRecvQueue {
  private items: Array<Buffer | null> = [];
  private waiters: Array<(val: Buffer | null) => void> = [];
  private closed = false;
  readonly maxSize: number;

  constructor(maxSize: number = WISP_MAX_RECV_QUEUE) {
    this.maxSize = maxSize;
  }

  get size(): number {
    return this.items.length;
  }

  put(chunk: Buffer): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(chunk);
      return;
    }
    this.items.push(chunk);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.(null);
    }
  }

  async get(): Promise<Buffer | null> {
    if (this.items.length > 0) {
      return this.items.shift() ?? null;
    }
    if (this.closed) {
      return null;
    }
    return new Promise<Buffer | null>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

export class DisabledUDPSocket implements WispSocketInterface {
  hostname: string;
  port: number;

  constructor(hostname: string, port: number) {
    this.hostname = hostname;
    this.port = port;
  }

  async connect(): Promise<void> {
    throw new SsrfBlockedError('UDP streams are disabled');
  }

  async recv(): Promise<null> {
    return null;
  }

  async send(): Promise<void> {
    throw new SsrfBlockedError('UDP streams are disabled');
  }

  async close(): Promise<void> {}
  pause(): void {}
  resume(): void {}
}

export interface GuardedTcpSocketDeps {
  allowedPorts: Set<number>;
  dnsResolver?: DnsResolver;
  connectTimeoutMs?: number;
  socketFactory?: () => net.Socket;
  onTargetConnect?: (info: { hostname: string; ip: string; port: number; family: 4 | 6 }) => void;
}

export function createGuardedWispTcpSocketClass(
  deps: GuardedTcpSocketDeps
): WispSocketConstructor {
  const timeoutMs = deps.connectTimeoutMs ?? WISP_DEFAULT_CONNECT_TIMEOUT_MS;

  return class GuardedWispTcpSocket implements WispSocketInterface {
    hostname: string;
    port: number;
    private socket: net.Socket | null = null;
    private paused = false;
    private connected = false;
    private closed = false;
    private readonly recvQueue = new AsyncRecvQueue(WISP_MAX_RECV_QUEUE);

    constructor(hostname: string, port: number) {
      this.hostname = hostname;
      this.port = port;
    }

    async connect(ipOverride: string | null = null): Promise<void> {
      const validated = await validateAndResolveWispTarget(
        this.hostname,
        this.port,
        deps.allowedPorts,
        deps.dnsResolver
      );

      if (ipOverride) {
        assertPublicIp(ipOverride);
      }

      // Always connect directly to one of the validated resolved IPs so Node never re-resolves DNS
      let targetsToTry = validated.targets;
      if (ipOverride) {
        const matched = validated.targets.find((t) => t.address === ipOverride);
        if (matched) {
          targetsToTry = [matched, ...validated.targets.filter((t) => t.address !== ipOverride)];
        }
      }

      let lastErr: unknown = null;
      for (let i = 0; i < targetsToTry.length; i++) {
        if (this.closed) {
          throw new Error('Socket closed before connect');
        }
        const target = targetsToTry[i];
        try {
          await this.connectToPinnedIp(validated.hostname, target);
          return;
        } catch (err) {
          lastErr = err;
          if (i === targetsToTry.length - 1) {
            throw err;
          }
        }
      }

      if (lastErr) throw lastErr;
    }

    private connectToPinnedIp(hostname: string, target: DnsResolvedTarget): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const sock = deps.socketFactory ? deps.socketFactory() : new net.Socket();
        this.socket = sock;
        sock.setNoDelay(true);

        let settled = false;
        const connectTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            sock.destroy(new Error(`Wisp TCP connect timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        if (typeof connectTimer.unref === 'function') connectTimer.unref();

        const fail = (err: unknown) => {
          clearTimeout(connectTimer);
          if (!settled) {
            settled = true;
            if (this.socket === sock) {
              this.socket = null;
            }
            reject(err instanceof Error ? err : new Error('TCP connection failed'));
          }
        };

        sock.once('connect', () => {
          clearTimeout(connectTimer);
          if (this.closed) {
            sock.destroy();
            fail(new Error('Socket closed during connect'));
            return;
          }
          this.connected = true;
          settled = true;
          resolve();
        });

        sock.on('data', (chunk: Buffer) => {
          this.recvQueue.put(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });

        sock.on('error', (err) => {
          if (!this.connected) {
            fail(err);
          } else {
            logger.warn('wisp.tcp.socket_error', {
              hostname,
              error: err.message,
            });
            this.recvQueue.close();
          }
        });

        sock.on('end', () => {
          if (this.socket === sock) {
            sock.destroy();
            this.socket = null;
          }
        });

        sock.on('close', () => {
          clearTimeout(connectTimer);
          if (!this.connected && !settled) {
            fail(new Error('TCP socket closed before connect'));
            return;
          }
          this.recvQueue.close();
          if (this.socket === sock) {
            this.socket = null;
          }
        });

        deps.onTargetConnect?.({
          hostname,
          ip: target.address,
          port: this.port,
          family: target.family,
        });

        // Connect strictly by validated IP address — never pass hostname to net.Socket.connect
        sock.connect({
          host: target.address,
          port: this.port,
          family: target.family,
        });
      });
    }

    async recv(): Promise<Buffer | null> {
      return this.recvQueue.get();
    }

    async send(data: Uint8Array | Buffer): Promise<void> {
      const sock = this.socket;
      if (!sock || sock.destroyed || !sock.writable) {
        return;
      }
      await new Promise<void>((resolve) => {
        try {
          sock.write(data, () => resolve());
        } catch {
          resolve();
        }
      });
    }

    async close(): Promise<void> {
      this.closed = true;
      this.recvQueue.close();
      const sock = this.socket;
      this.socket = null;
      if (sock && !sock.destroyed) {
        try {
          sock.end();
          sock.destroy();
        } catch {
          // ignore
        }
      }
    }

    pause(): void {
      if (this.socket && this.recvQueue.size >= this.recvQueue.maxSize) {
        this.socket.pause();
        this.paused = true;
      }
    }

    resume(): void {
      if (this.socket && this.paused) {
        this.socket.resume();
        this.paused = false;
      }
    }
  };
}

function rejectUpgrade(socket: net.Socket | Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  } catch {
    // ignore closed socket
  }
}

function extractClientIp(req: http.IncomingMessage): string {
  const realIp = wisp.parse_real_ip(req.headers, req.socket.remoteAddress);
  return realIp || req.socket.remoteAddress || 'unknown';
}

export function extractWispTokenFromPath(pathname: string): string | null {
  // Require strict /wisp/<token>/ shape with trailing slash so wisp-js handles Wisp protocol, never WSProxy
  const match = /^\/wisp\/([^/]+)\/$/.exec(pathname);
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

export interface WispGatewayDeps {
  appConfig?: AppConfig;
  tokenManager?: WispTokenManager;
  dnsResolver?: DnsResolver;
  socketFactory?: () => net.Socket;
  onTargetConnect?: (info: { hostname: string; ip: string; port: number; family: 4 | 6 }) => void;
}

export interface WispGatewayHandle {
  tokenManager: WispTokenManager;
  getStats: () => { activeConnections: number; activeIps: number };
}

export function applyWispSecurityOptions(
  appConfig: AppConfig,
  dnsResolver?: DnsResolver
): void {
  wisp.options.allow_udp_streams = false;
  wisp.options.allow_tcp_streams = true;
  wisp.options.allow_private_ips = false;
  wisp.options.allow_loopback_ips = false;
  wisp.options.allow_direct_ip = true;
  wisp.options.port_whitelist = Array.from(appConfig.allowedPorts);
  wisp.options.port_blacklist = null;
  wisp.options.stream_limit_total = appConfig.wispMaxStreamsPerConn;
  wisp.options.stream_limit_per_host = appConfig.wispMaxStreamsPerHost;
  wisp.options.dns_ttl = 0;
  wisp.options.dns_cache_size = 1;
  wisp.options.dns_method = async (hostname: string) => {
    const bare = validateWispHostnameAndPort(hostname, 443, new Set([443]));
    const targets = await resolveAndValidateAllDns(bare, dnsResolver);
    return targets[0].address;
  };
}

export function attachWispGateway(
  server: http.Server,
  deps: WispGatewayDeps = {}
): WispGatewayHandle {
  const appConfig = deps.appConfig ?? defaultConfig;
  const tokenManager =
    deps.tokenManager ??
    new WispTokenManager({
      secret: appConfig.proxySecretKey,
      ttlMs: appConfig.wispTokenTtlMs,
    });

  applyWispSecurityOptions(appConfig, deps.dnsResolver);

  const upgradeRateLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: appConfig.wispUpgradeRateLimitPerMin,
  });

  const activeByIp = new Map<string, number>();
  let activeTotal = 0;

  const GuardedTcpSocket = createGuardedWispTcpSocketClass({
    allowedPorts: appConfig.allowedPorts,
    dnsResolver: deps.dnsResolver,
    socketFactory: deps.socketFactory,
    onTargetConnect: deps.onTargetConnect,
  });

  server.on('upgrade', (req, socket, head) => {
    const reqUrlRaw = req.url || '';
    if (!reqUrlRaw.startsWith('/wisp/') && reqUrlRaw !== '/wisp') {
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(reqUrlRaw, `http://${req.headers.host || 'localhost'}`);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (!parsedUrl.pathname.startsWith('/wisp/') && parsedUrl.pathname !== '/wisp') {
      return;
    }

    if (!appConfig.vbrowserPlusEnabled) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : null;
    const originResolution = resolveScramjetProxyOrigin(req, appConfig);
    if (!originResolution.available || !originResolution.proxyOrigin) {
      logger.warn('wisp.upgrade.unavailable');
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const token = extractWispTokenFromPath(parsedUrl.pathname);
    if (!token) {
      logger.warn('wisp.upgrade.missing_token');
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    // Require Origin header to strictly match the separate Scramjet proxy origin
    const tokenCheck = tokenManager.verifyToken(token, originHeader);
    if (!tokenCheck.valid || tokenCheck.payload?.origin !== originResolution.proxyOrigin) {
      logger.warn('wisp.upgrade.auth_failed', {
        reason: tokenCheck.reason || 'Origin mismatch',
      });
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const clientIp = extractClientIp(req);
    const rate = upgradeRateLimiter.consume(clientIp);
    if (!rate.allowed) {
      logger.warn('wisp.upgrade.rate_limited');
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }

    const ipCount = activeByIp.get(clientIp) ?? 0;
    if (
      activeTotal >= appConfig.wispMaxConnections ||
      ipCount >= appConfig.wispMaxConnectionsPerIp
    ) {
      logger.warn('wisp.upgrade.connection_limit');
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }

    activeTotal += 1;
    activeByIp.set(clientIp, ipCount + 1);

    let cleaned = false;
    let idleTimer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      activeTotal = Math.max(0, activeTotal - 1);
      const current = activeByIp.get(clientIp) ?? 1;
      if (current <= 1) activeByIp.delete(clientIp);
      else activeByIp.set(clientIp, current - 1);
    };

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!socket.destroyed) {
          socket.destroy();
        }
        cleanup();
      }, appConfig.wispIdleTimeoutMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    resetIdle();
    socket.on('data', resetIdle);
    socket.once('close', cleanup);
    socket.once('error', cleanup);

    // Strip the secret token from req.url before handing off to wisp-js so tokens are never logged
    req.url = '/wisp/';

    wisp.routeRequest(req, socket, head, {
      TCPSocket: GuardedTcpSocket,
      UDPSocket: DisabledUDPSocket,
      ping_interval: 25,
    });
  });

  return {
    tokenManager,
    getStats: () => ({
      activeConnections: activeTotal,
      activeIps: activeByIp.size,
    }),
  };
}
