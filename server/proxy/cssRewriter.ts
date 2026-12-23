export type AssetProxyUrlBuilder = (resolvedUrl: string) => string;

const ALLOWED_DATA_URI_PATTERN = /^data:(image\/(png|jpeg|jpg|gif|webp|svg\+xml|x-icon|vnd\.microsoft\.icon)|font\/(woff|woff2|ttf|otf)|application\/font-woff2?)[;,]/i;

export function resolveSafeUrl(raw: string, baseUrl: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('about:') ||
    lower.startsWith('blob:')
  ) {
    return null;
  }

  if (lower.startsWith('data:')) {
    return ALLOWED_DATA_URI_PATTERN.test(trimmed) ? trimmed : null;
  }

  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

export function rewriteCssUrls(
  cssText: string,
  baseUrl: string,
  buildAssetUrl: AssetProxyUrlBuilder
): string {
  if (!cssText) return cssText;

  // Rewrite @import "..." or @import '...' (without url())
  let result = cssText.replace(
    /@import\s+(["'])([^"']+)\1/gi,
    (_match, quote: string, rawPath: string) => {
      const resolved = resolveSafeUrl(rawPath, baseUrl);
      if (!resolved) return '/* blocked-import */';
      if (resolved.startsWith('data:')) return `@import ${quote}${resolved}${quote}`;
      return `@import ${quote}${buildAssetUrl(resolved)}${quote}`;
    }
  );

  // Rewrite url(...) occurrences
  result = result.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
    (match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const rawRef = (dq ?? sq ?? bare ?? '').trim();
      if (!rawRef || rawRef.startsWith('#')) {
        return match;
      }
      const resolved = resolveSafeUrl(rawRef, baseUrl);
      if (!resolved) {
        return 'url("about:blank")';
      }
      if (resolved.startsWith('data:')) {
        return `url("${resolved}")`;
      }
      return `url("${buildAssetUrl(resolved)}")`;
    }
  );

  return result;
}
