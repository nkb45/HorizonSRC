import { config } from '../config.ts';
import { SsrfBlockedError } from '../security/ipGuard.ts';
import { resolveAndValidateDns } from '../security/ssrfFetcher.ts';
import { InvalidTargetUrlError, validateTargetUrl, validateWebSocketUrl } from '../security/urlValidator.ts';

const BLOCKED_EXPLICIT_SCHEMES = /^(file|chrome|chrome-extension|chrome-search|devtools|view-source|ftp|gopher|javascript|vbscript):/i;
const SAFE_INLINE_SCHEMES = /^(about:blank|data:|blob:)/i;

/**
 * Validates top-level navigation URLs strictly for Headless Chromium.
 * Only http:// and https:// public targets are allowed.
 */
export async function validateHeadlessNavigationUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new InvalidTargetUrlError('URL cannot be empty.');
  }
  if (BLOCKED_EXPLICIT_SCHEMES.test(trimmed)) {
    throw new SsrfBlockedError('This URL scheme is blocked for security.');
  }
  const validated = validateTargetUrl(trimmed, config.allowedPorts);
  await resolveAndValidateDns(validated.hostname);
  return validated;
}

/**
 * Validates every subresource / redirect / fetch / XHR / WebSocket request made by Chromium.
 * Returns { allowed: true } or { allowed: false, reason }.
 */
export async function validateChromiumRequestUrl(
  rawUrl: string,
  resourceType: string
): Promise<{ allowed: true } | { allowed: false; reason: string; originHost?: string }> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Empty request URL' };
  }
  if (trimmed === 'about:blank') {
    return { allowed: true };
  }
  if (SAFE_INLINE_SCHEMES.test(trimmed)) {
    // Allow data:/blob: only for non-navigation subresources (images, fonts, scripts, styles, media)
    if (resourceType === 'document' && /^data:/i.test(trimmed)) {
      return { allowed: false, reason: 'Top-level data: document navigation blocked' };
    }
    return { allowed: true };
  }
  if (BLOCKED_EXPLICIT_SCHEMES.test(trimmed)) {
    return { allowed: false, reason: 'Blocked browser-internal or unsafe scheme' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'Malformed request URL' };
  }

  const originHost = parsed.host;

  try {
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      validateWebSocketUrl(trimmed, config.allowedPorts);
    } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      validateTargetUrl(trimmed, config.allowedPorts);
    } else {
      return { allowed: false, reason: `Unsupported protocol: ${parsed.protocol}`, originHost };
    }
    await resolveAndValidateDns(parsed.hostname);
    return { allowed: true };
  } catch (err) {
    if (err instanceof SsrfBlockedError || err instanceof InvalidTargetUrlError) {
      return { allowed: false, reason: err.message, originHost };
    }
    return {
      allowed: false,
      reason: err instanceof Error ? err.message : 'Host validation failed',
      originHost,
    };
  }
}

/**
 * Strips query parameters, fragments, and secrets before exposing diagnostic text.
 */
export function sanitizeDiagnosticText(input: string): string {
  return input
    .replace(/https?:\/\/[^\s"'<>?#]+[^\s"'<>]*/gi, (match) => {
      try {
        const u = new URL(match);
        return `${u.protocol}//${u.host}${u.pathname}`;
      } catch {
        return '[URL]';
      }
    })
    .replace(/(token|key|secret|password|cookie|sid|hsid|bsid)=[^&\s]+/gi, '$1=[REDACTED]')
    .slice(0, 240);
}
