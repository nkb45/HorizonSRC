export type AssetProxyUrlBuilder = (resolvedUrl: string) => string;

const ALLOWED_DATA_URI_PATTERN =
  /^data:(image\/(png|jpeg|jpg|gif|webp|avif|apng|bmp|tiff|svg\+xml|x-icon|vnd\.microsoft\.icon)|font\/(woff|woff2|ttf|otf|sfnt|collection)|application\/(font-woff2?|font-sfnt|x-font-woff|x-font-ttf|vnd\.ms-fontobject))[;,]/i;

const ALREADY_PROXIED_PATH_PATTERN =
  /^\/(?:browser\/(?:page|asset|resolve|form|download|fetch|events|ws)|proxy(?:\/asset)?)(?:[?#]|$)/i;

export function isAlreadyProxiedPath(raw: string): boolean {
  const trimmed = raw.trim();
  return ALREADY_PROXIED_PATH_PATTERN.test(trimmed);
}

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
    lower.startsWith('blob:') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('tel:') ||
    lower.startsWith('sms:')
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

/**
 * Rewrites a URL while keeping any trailing #fragment outside the proxied URL
 * (important for SVG sprites like /sprite.svg#icon and CSS filter references).
 */
export function rewriteUrlPreservingFragment(
  resolvedUrl: string,
  buildAssetUrl: AssetProxyUrlBuilder
): string {
  if (resolvedUrl.startsWith('data:')) {
    return resolvedUrl;
  }
  const hashIdx = resolvedUrl.indexOf('#');
  if (hashIdx === -1) {
    return buildAssetUrl(resolvedUrl);
  }
  const baseWithoutHash = resolvedUrl.slice(0, hashIdx);
  const fragment = resolvedUrl.slice(hashIdx);
  return `${buildAssetUrl(baseWithoutHash)}${fragment}`;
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
    (match, quote: string, rawPath: string) => {
      if (isAlreadyProxiedPath(rawPath)) return match;
      const resolved = resolveSafeUrl(rawPath, baseUrl);
      if (!resolved) return '/* blocked-import */';
      if (resolved.startsWith('data:')) return `@import ${quote}${resolved}${quote}`;
      return `@import ${quote}${rewriteUrlPreservingFragment(resolved, buildAssetUrl)}${quote}`;
    }
  );

  // Rewrite quoted bare URLs inside image-set(...) / -webkit-image-set(...)
  result = result.replace(
    /((?:-webkit-)?image-set\()([^)]+)\)/gi,
    (_match, fnPrefix: string, inner: string) => {
      const updatedInner = inner.replace(
        /(^|,)\s*(["'])([^"']+)\2/g,
        (partMatch, sep: string, quote: string, rawPath: string) => {
          if (isAlreadyProxiedPath(rawPath)) return partMatch;
          const resolved = resolveSafeUrl(rawPath, baseUrl);
          if (!resolved) return `${sep} url("about:blank")`;
          if (resolved.startsWith('data:')) return `${sep} ${quote}${resolved}${quote}`;
          return `${sep} ${quote}${rewriteUrlPreservingFragment(resolved, buildAssetUrl)}${quote}`;
        }
      );
      return `${fnPrefix}${updatedInner})`;
    }
  );

  // Rewrite url(...) occurrences (skip already proxied paths and #fragments)
  result = result.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
    (match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const rawRef = (dq ?? sq ?? bare ?? '').trim();
      if (!rawRef || rawRef.startsWith('#') || isAlreadyProxiedPath(rawRef)) {
        return match;
      }
      const resolved = resolveSafeUrl(rawRef, baseUrl);
      if (!resolved) {
        return 'url("about:blank")';
      }
      if (resolved.startsWith('data:')) {
        return `url("${resolved}")`;
      }
      return `url("${rewriteUrlPreservingFragment(resolved, buildAssetUrl)}")`;
    }
  );

  return result;
}
