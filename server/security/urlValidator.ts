import net from 'node:net';
import { assertPublicIp, SsrfBlockedError } from './ipGuard.ts';

const MAX_URL_LENGTH = 4096;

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

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.arpa',
  '.localdomain',
];

export class InvalidTargetUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTargetUrlError';
  }
}

function validateHostAndPort(parsed: URL, allowedPorts: Set<number>): void {
  if (parsed.username || parsed.password) {
    throw new InvalidTargetUrlError('URLs containing embedded credentials are not allowed');
  }

  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const effectivePort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : isSecure
      ? 443
      : 80;

  if (!Number.isInteger(effectivePort) || !allowedPorts.has(effectivePort)) {
    throw new InvalidTargetUrlError(`Port ${effectivePort} is not permitted`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!hostname) {
    throw new InvalidTargetUrlError('URL missing hostname');
  }

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new SsrfBlockedError('Access to restricted internal hostname is forbidden');
  }

  for (const suffix of BLOCKED_SUFFIXES) {
    if (hostname.endsWith(suffix)) {
      throw new SsrfBlockedError('Access to restricted domain suffix is forbidden');
    }
  }

  const bareHost = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bareHost) !== 0) {
    assertPublicIp(bareHost);
  } else if (!hostname.includes('.')) {
    // Reject single-label hostnames (e.g. intranet services like http://redis or http://db)
    throw new SsrfBlockedError('Single-label internal hostnames are not permitted');
  }
}

export function validateTargetUrl(rawUrl: string, allowedPorts: Set<number>): URL {
  if (typeof rawUrl !== 'string') {
    throw new InvalidTargetUrlError('URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new InvalidTargetUrlError('URL is empty or exceeds maximum length');
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new InvalidTargetUrlError('URL contains invalid control characters');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidTargetUrlError('Malformed URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidTargetUrlError(`Unsupported protocol: ${parsed.protocol}`);
  }

  validateHostAndPort(parsed, allowedPorts);
  return parsed;
}

export function validateWebSocketUrl(rawUrl: string, allowedPorts: Set<number>): URL {
  if (typeof rawUrl !== 'string') {
    throw new InvalidTargetUrlError('WebSocket URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new InvalidTargetUrlError('WebSocket URL is empty or exceeds maximum length');
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new InvalidTargetUrlError('WebSocket URL contains invalid control characters');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidTargetUrlError('Malformed WebSocket URL');
  }

  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new InvalidTargetUrlError(`Unsupported WebSocket protocol: ${parsed.protocol}`);
  }

  validateHostAndPort(parsed, allowedPorts);
  return parsed;
}
