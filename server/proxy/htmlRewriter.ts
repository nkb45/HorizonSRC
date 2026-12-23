import * as cheerio from 'cheerio';
import { resolveSafeUrl, rewriteCssUrls } from './cssRewriter.ts';

export interface HtmlRewriteOptions {
  baseUrl: string;
  sessionId: string;
  tabId: string;
  encryptTargetUrl: (targetUrl: string) => string;
}

export interface HtmlRewriteResult {
  html: string;
  title: string;
}

function buildPageProxyUrl(
  sessionId: string,
  tabId: string,
  encryptedToken: string
): string {
  const params = new URLSearchParams({
    sid: sessionId,
    u: encryptedToken,
  });
  if (tabId) {
    params.set('tab', tabId);
  }
  return `/proxy?${params.toString()}`;
}

function buildAssetProxyUrl(sessionId: string, encryptedToken: string): string {
  const params = new URLSearchParams({
    sid: sessionId,
    u: encryptedToken,
  });
  return `/proxy/asset?${params.toString()}`;
}

function rewriteSrcset(
  srcset: string,
  effectiveBaseUrl: string,
  rewriteAsset: (resolvedUrl: string) => string
): string {
  return srcset
    .split(',')
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) return '';
      const parts = trimmed.split(/\s+/);
      const rawUrl = parts[0];
      const descriptor = parts.slice(1).join(' ');
      const resolved = resolveSafeUrl(rawUrl, effectiveBaseUrl);
      if (!resolved) return '';
      const proxied = resolved.startsWith('data:') ? resolved : rewriteAsset(resolved);
      return descriptor ? `${proxied} ${descriptor}` : proxied;
    })
    .filter(Boolean)
    .join(', ');
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function rewriteHtmlDocument(
  rawHtml: string,
  options: HtmlRewriteOptions
): HtmlRewriteResult {
  const $ = cheerio.load(rawHtml);

  // Respect <base href> if valid http/https, then remove it so relative links don't bypass proxy
  let effectiveBaseUrl = options.baseUrl;
  const baseEl = $('base[href]').first();
  if (baseEl.length > 0) {
    const rawBaseHref = baseEl.attr('href') || '';
    const resolvedBase = resolveSafeUrl(rawBaseHref, options.baseUrl);
    if (resolvedBase && !resolvedBase.startsWith('data:')) {
      effectiveBaseUrl = resolvedBase;
    }
    $('base').remove();
  }

  // Remove upstream CSP/frame-busting meta tags; HorizonSRC sets strict sandbox CSP headers
  $('meta[http-equiv]').each((_idx, el) => {
    const equiv = ($(el).attr('http-equiv') || '').trim().toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'x-frame-options') {
      $(el).remove();
    } else if (equiv === 'refresh') {
      const content = $(el).attr('content') || '';
      const urlMatch = content.match(/^\s*(\d+)\s*;\s*url\s*=\s*(.+)$/i);
      if (urlMatch) {
        const delay = urlMatch[1];
        const rawTarget = urlMatch[2].replace(/^['"]|['"]$/g, '').trim();
        const resolved = resolveSafeUrl(rawTarget, effectiveBaseUrl);
        if (resolved && !resolved.startsWith('data:')) {
          const proxied = buildPageProxyUrl(
            options.sessionId,
            options.tabId,
            options.encryptTargetUrl(resolved)
          );
          $(el).attr('content', `${delay};url=${proxied}`);
        } else {
          $(el).remove();
        }
      }
    }
  });

  const makeAssetUrl = (resolvedUrl: string): string =>
    buildAssetProxyUrl(options.sessionId, options.encryptTargetUrl(resolvedUrl));

  const makePageUrl = (resolvedUrl: string): string =>
    buildPageProxyUrl(options.sessionId, options.tabId, options.encryptTargetUrl(resolvedUrl));

  // Rewrite page navigation links (<a href>, <area href>)
  $('a[href], area[href]').each((_idx, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    const trimmed = href.trim();
    if (trimmed.startsWith('#')) return;

    const resolved = resolveSafeUrl(trimmed, effectiveBaseUrl);
    if (!resolved || resolved.startsWith('data:')) {
      $(el).attr('href', '#');
      $(el).removeAttr('target');
      return;
    }

    $(el).attr('href', makePageUrl(resolved));

    // Keep navigation inside the sandboxed tab iframe rather than trying to hijack top/new window
    const target = ($(el).attr('target') || '').trim().toLowerCase();
    if (target === '_top' || target === '_parent' || target === '_blank') {
      $(el).attr('target', '_self');
    }
  });

  // Rewrite nested frames
  $('iframe[src], frame[src]').each((_idx, el) => {
    const src = $(el).attr('src');
    if (!src) return;
    const resolved = resolveSafeUrl(src, effectiveBaseUrl);
    if (!resolved || resolved.startsWith('data:')) {
      $(el).attr('src', 'about:blank');
      return;
    }
    $(el).attr('src', makePageUrl(resolved));
  });

  // Rewrite media, scripts, embeds
  $(
    'img[src], script[src], source[src], video[src], audio[src], track[src], embed[src], input[src]'
  ).each((_idx, el) => {
    const src = $(el).attr('src');
    if (!src) return;
    const resolved = resolveSafeUrl(src, effectiveBaseUrl);
    if (!resolved) {
      $(el).removeAttr('src');
      return;
    }
    if (resolved.startsWith('data:')) {
      $(el).attr('src', resolved);
      return;
    }
    $(el).attr('src', makeAssetUrl(resolved));
  });

  // Handle lazy-load attributes commonly used on images
  $('img[data-src]').each((_idx, el) => {
    const dataSrc = $(el).attr('data-src');
    if (!dataSrc) return;
    const resolved = resolveSafeUrl(dataSrc, effectiveBaseUrl);
    if (resolved && !resolved.startsWith('data:')) {
      $(el).attr('data-src', makeAssetUrl(resolved));
    }
  });

  // Rewrite video posters
  $('video[poster]').each((_idx, el) => {
    const poster = $(el).attr('poster');
    if (!poster) return;
    const resolved = resolveSafeUrl(poster, effectiveBaseUrl);
    if (!resolved) {
      $(el).removeAttr('poster');
      return;
    }
    if (!resolved.startsWith('data:')) {
      $(el).attr('poster', makeAssetUrl(resolved));
    }
  });

  // Rewrite <object data="...">
  $('object[data]').each((_idx, el) => {
    const dataAttr = $(el).attr('data');
    if (!dataAttr) return;
    const resolved = resolveSafeUrl(dataAttr, effectiveBaseUrl);
    if (!resolved || resolved.startsWith('data:')) {
      $(el).removeAttr('data');
      return;
    }
    $(el).attr('data', makeAssetUrl(resolved));
  });

  // Rewrite srcset on <img> and <source>
  $('img[srcset], source[srcset]').each((_idx, el) => {
    const srcset = $(el).attr('srcset');
    if (!srcset) return;
    const rewritten = rewriteSrcset(srcset, effectiveBaseUrl, makeAssetUrl);
    if (rewritten) {
      $(el).attr('srcset', rewritten);
    } else {
      $(el).removeAttr('srcset');
    }
  });

  // Rewrite <link href="..."> (stylesheets, icons, preload, etc.)
  $('link[href]').each((_idx, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    const rel = ($(el).attr('rel') || '').toLowerCase();
    // Drop manifest/preconnect/dns-prefetch links that leak origin info
    if (rel.includes('manifest') || rel.includes('preconnect') || rel.includes('dns-prefetch')) {
      $(el).remove();
      return;
    }
    const resolved = resolveSafeUrl(href, effectiveBaseUrl);
    if (!resolved) {
      $(el).remove();
      return;
    }
    if (resolved.startsWith('data:')) {
      $(el).attr('href', resolved);
      return;
    }
    $(el).attr('href', makeAssetUrl(resolved));
  });

  // Rewrite GET forms so query params append cleanly via /proxy?sid=...&u=<encryptedBase>&...
  $('form').each((_idx, el) => {
    const method = ($(el).attr('method') || 'get').trim().toLowerCase();
    const rawAction = $(el).attr('action') || effectiveBaseUrl;
    const resolved = resolveSafeUrl(rawAction, effectiveBaseUrl);

    if (!resolved || resolved.startsWith('data:') || method !== 'get') {
      // Force GET navigation model; neutralize unsafe or non-GET actions
      $(el).attr('method', 'get');
      $(el).attr('action', '/proxy');
      if (!resolved || resolved.startsWith('data:')) {
        return;
      }
    }

    const encryptedAction = options.encryptTargetUrl(resolved);
    $(el).attr('method', 'get');
    $(el).attr('action', '/proxy');
    $(el).removeAttr('target');

    // Remove conflicting hidden fields before injecting proxy routing fields
    $(el).find('input[name="sid"], input[name="u"], input[name="tab"]').remove();
    $(el).prepend(
      `<input type="hidden" name="sid" value="${cheerio.load('')('<div>').text(options.sessionId).html()}" />` +
        `<input type="hidden" name="u" value="${cheerio.load('')('<div>').text(encryptedAction).html()}" />` +
        (options.tabId
          ? `<input type="hidden" name="tab" value="${cheerio.load('')('<div>').text(options.tabId).html()}" />`
          : '')
    );
  });

  // Rewrite <style> blocks
  $('style').each((_idx, el) => {
    const css = $(el).html();
    if (css) {
      $(el).html(rewriteCssUrls(css, effectiveBaseUrl, makeAssetUrl));
    }
  });

  // Rewrite inline style="..." attributes
  $('[style]').each((_idx, el) => {
    const inlineStyle = $(el).attr('style');
    if (inlineStyle) {
      $(el).attr('style', rewriteCssUrls(inlineStyle, effectiveBaseUrl, makeAssetUrl));
    }
  });

  // Remove integrity/crossorigin attributes that break rewritten assets
  $('[integrity]').removeAttr('integrity');
  $('[crossorigin]').removeAttr('crossorigin');

  const rawTitle = $('title').first().text().trim();
  const title = rawTitle || effectiveBaseUrl;

  const navConfigJson = safeJsonForInlineScript({
    tabId: options.tabId,
    baseUrl: effectiveBaseUrl,
  });

  const dynamicLinkGuardScript =
    `<script>(function(){try{var cfg=${navConfigJson};` +
    `document.addEventListener('click',function(ev){` +
    `var el=ev.target&&ev.target.closest?ev.target.closest('a[href],area[href]'):null;` +
    `if(!el)return;` +
    `var raw=el.getAttribute('href')||'';` +
    `if(!raw||raw.charAt(0)==='#'||raw.indexOf('/proxy?')===0)return;` +
    `ev.preventDefault();` +
    `try{var abs=new URL(raw,cfg.baseUrl).toString();` +
    `if(/^https?:\\/\\//i.test(abs)){window.parent.postMessage({type:'HORIZON_PROXY_NAV_REQUEST',tabId:cfg.tabId,url:abs},'*');}` +
    `}catch(_e){}` +
    `},true);}catch(e){}})();</script>`;

  if ($('head').length > 0) {
    $('head').prepend(dynamicLinkGuardScript);
  } else {
    $.root().prepend(dynamicLinkGuardScript);
  }

  const currentEncryptedToken = options.encryptTargetUrl(options.baseUrl);
  const metaPayload = safeJsonForInlineScript({
    type: 'HORIZON_PROXY_PAGE_LOADED',
    tabId: options.tabId,
    title,
    displayUrl: options.baseUrl,
    encryptedToken: currentEncryptedToken,
  });

  const bridgeScript = `<script>(function(){try{window.parent.postMessage(${metaPayload},'*');}catch(e){}})();</script>`;
  if ($('body').length > 0) {
    $('body').append(bridgeScript);
  } else {
    $.root().append(bridgeScript);
  }

  return {
    html: $.html(),
    title,
  };
}
