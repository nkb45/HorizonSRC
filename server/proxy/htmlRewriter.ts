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

type CheerioDocument = NonNullable<ReturnType<cheerio.CheerioAPI['root']>['0']>;
type CheerioChildNode = CheerioDocument['children'][number];
type DomElement = Extract<CheerioChildNode, { tagName: string }>;

function collectElements(root: CheerioDocument | undefined): DomElement[] {
  const out: DomElement[] = [];
  if (!root || !Array.isArray(root.children)) {
    return out;
  }
  const stack: CheerioChildNode[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    stack.push(root.children[i]);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'tag' || node.type === 'script' || node.type === 'style') {
      out.push(node as DomElement);
    }
    if ('children' in node && Array.isArray(node.children) && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]);
      }
    }
  }
  return out;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const SRC_ELEMENT_TAGS = new Set([
  'img',
  'script',
  'source',
  'video',
  'audio',
  'track',
  'embed',
  'input',
]);

export function rewriteHtmlDocument(
  rawHtml: string,
  options: HtmlRewriteOptions
): HtmlRewriteResult {
  const $ = cheerio.load(rawHtml);
  const elements = collectElements($.root()[0]);

  // Respect <base href> if valid http/https, then remove all <base> tags
  let effectiveBaseUrl = options.baseUrl;
  let baseResolved = false;
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.name === 'base') {
      if (!baseResolved && el.attribs && typeof el.attribs.href === 'string') {
        const resolvedBase = resolveSafeUrl(el.attribs.href, options.baseUrl);
        if (resolvedBase && !resolvedBase.startsWith('data:')) {
          effectiveBaseUrl = resolvedBase;
        }
        baseResolved = true;
      }
      $(el).remove();
    }
  }

  const encCache = new Map<string, string>();
  const encryptMemo = (resolvedUrl: string): string => {
    let tok = encCache.get(resolvedUrl);
    if (tok === undefined) {
      tok = options.encryptTargetUrl(resolvedUrl);
      if (encCache.size < 2000) encCache.set(resolvedUrl, tok);
    }
    return tok;
  };

  const SAFE_QUERY_VALUE_RE = /^[A-Za-z0-9_.-]+$/;
  const encodeQueryVal = (value: string): string =>
    SAFE_QUERY_VALUE_RE.test(value)
      ? value
      : encodeURIComponent(value).replace(
          /[!'()*]/g,
          (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
        );

  const urlEncodedSid = encodeQueryVal(options.sessionId);
  const urlEncodedTabSuffix = options.tabId ? `&tab=${encodeQueryVal(options.tabId)}` : '';
  const assetPrefix = `/proxy/asset?sid=${urlEncodedSid}&u=`;
  const pagePrefix = `/proxy?sid=${urlEncodedSid}&u=`;

  const assetUrlMemo = new Map<string, string>();
  const makeAssetUrl = (resolvedUrl: string): string => {
    let url = assetUrlMemo.get(resolvedUrl);
    if (url === undefined) {
      url = `${assetPrefix}${encodeQueryVal(encryptMemo(resolvedUrl))}`;
      if (assetUrlMemo.size < 2000) assetUrlMemo.set(resolvedUrl, url);
    }
    return url;
  };

  const pageUrlMemo = new Map<string, string>();
  const makePageUrl = (resolvedUrl: string): string => {
    let url = pageUrlMemo.get(resolvedUrl);
    if (url === undefined) {
      url = `${pagePrefix}${encodeQueryVal(encryptMemo(resolvedUrl))}${urlEncodedTabSuffix}`;
      if (pageUrlMemo.size < 2000) pageUrlMemo.set(resolvedUrl, url);
    }
    return url;
  };

  const escSid = escapeHtmlAttr(options.sessionId);
  const escTab = options.tabId ? escapeHtmlAttr(options.tabId) : '';

  let headEl: DomElement | null = null;
  let bodyEl: DomElement | null = null;
  let firstTitleEl: DomElement | null = null;

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const tag = el.name;
    const attribs = el.attribs;
    if (!attribs) continue;

    if (tag === 'head' && !headEl) headEl = el;
    else if (tag === 'body' && !bodyEl) bodyEl = el;
    else if (tag === 'title' && !firstTitleEl) firstTitleEl = el;

    if (tag === 'base') continue;

    if (tag === 'meta' && attribs['http-equiv'] !== undefined) {
      const equiv = (attribs['http-equiv'] || '').trim().toLowerCase();
      if (equiv === 'content-security-policy' || equiv === 'x-frame-options') {
        $(el).remove();
        continue;
      }
      if (equiv === 'refresh') {
        const content = attribs.content || '';
        const urlMatch = content.match(/^\s*(\d+)\s*;\s*url\s*=\s*(.+)$/i);
        if (urlMatch) {
          const delay = urlMatch[1];
          const rawTarget = urlMatch[2].replace(/^['"]|['"]$/g, '').trim();
          const resolved = resolveSafeUrl(rawTarget, effectiveBaseUrl);
          if (resolved && !resolved.startsWith('data:')) {
            attribs.content = `${delay};url=${makePageUrl(resolved)}`;
          } else {
            $(el).remove();
            continue;
          }
        }
      }
    }

    if ((tag === 'a' || tag === 'area') && attribs.href !== undefined) {
      const trimmed = attribs.href.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const resolved = resolveSafeUrl(trimmed, effectiveBaseUrl);
        if (!resolved || resolved.startsWith('data:')) {
          attribs.href = '#';
          delete attribs.target;
        } else {
          attribs.href = makePageUrl(resolved);
          const target = (attribs.target || '').trim().toLowerCase();
          if (target === '_top' || target === '_parent' || target === '_blank') {
            attribs.target = '_self';
          }
        }
      }
    }

    if ((tag === 'iframe' || tag === 'frame') && attribs.src !== undefined && attribs.src) {
      const resolved = resolveSafeUrl(attribs.src, effectiveBaseUrl);
      attribs.src = !resolved || resolved.startsWith('data:') ? 'about:blank' : makePageUrl(resolved);
    }

    if (SRC_ELEMENT_TAGS.has(tag) && attribs.src !== undefined && attribs.src) {
      const resolved = resolveSafeUrl(attribs.src, effectiveBaseUrl);
      if (!resolved) {
        delete attribs.src;
      } else {
        attribs.src = resolved.startsWith('data:') ? resolved : makeAssetUrl(resolved);
      }
    }

    if (tag === 'img' && attribs['data-src'] !== undefined && attribs['data-src']) {
      const resolved = resolveSafeUrl(attribs['data-src'], effectiveBaseUrl);
      if (resolved && !resolved.startsWith('data:')) {
        attribs['data-src'] = makeAssetUrl(resolved);
      }
    }

    if (tag === 'video' && attribs.poster !== undefined && attribs.poster) {
      const resolved = resolveSafeUrl(attribs.poster, effectiveBaseUrl);
      if (!resolved) {
        delete attribs.poster;
      } else if (!resolved.startsWith('data:')) {
        attribs.poster = makeAssetUrl(resolved);
      }
    }

    if (tag === 'object' && attribs.data !== undefined && attribs.data) {
      const resolved = resolveSafeUrl(attribs.data, effectiveBaseUrl);
      if (!resolved || resolved.startsWith('data:')) {
        delete attribs.data;
      } else {
        attribs.data = makeAssetUrl(resolved);
      }
    }

    if ((tag === 'img' || tag === 'source') && attribs.srcset !== undefined && attribs.srcset) {
      const rewritten = rewriteSrcset(attribs.srcset, effectiveBaseUrl, makeAssetUrl);
      if (rewritten) attribs.srcset = rewritten;
      else delete attribs.srcset;
    }

    if (tag === 'link' && attribs.href !== undefined && attribs.href) {
      const rel = (attribs.rel || '').toLowerCase();
      if (rel.includes('manifest') || rel.includes('preconnect') || rel.includes('dns-prefetch')) {
        $(el).remove();
        continue;
      }
      const resolved = resolveSafeUrl(attribs.href, effectiveBaseUrl);
      if (!resolved) {
        $(el).remove();
        continue;
      }
      attribs.href = resolved.startsWith('data:') ? resolved : makeAssetUrl(resolved);
    }

    if (tag === 'form') {
      const method = (attribs.method || 'get').trim().toLowerCase();
      const rawAction = attribs.action || effectiveBaseUrl;
      const resolved = resolveSafeUrl(rawAction, effectiveBaseUrl);

      if (!resolved || resolved.startsWith('data:') || method !== 'get') {
        attribs.method = 'get';
        attribs.action = '/proxy';
        if (!resolved || resolved.startsWith('data:')) {
          continue;
        }
      }

      const encryptedAction = encryptMemo(resolved);
      attribs.method = 'get';
      attribs.action = '/proxy';
      delete attribs.target;

      $(el).find('input[name="sid"], input[name="u"], input[name="tab"]').remove();
      $(el).prepend(
        `<input type="hidden" name="sid" value="${escSid}" />` +
          `<input type="hidden" name="u" value="${escapeHtmlAttr(encryptedAction)}" />` +
          (escTab ? `<input type="hidden" name="tab" value="${escTab}" />` : '')
      );
    }

    if (tag === 'style') {
      const css = $(el).html();
      if (css) {
        $(el).html(rewriteCssUrls(css, effectiveBaseUrl, makeAssetUrl));
      }
    }

    if (attribs.style !== undefined && attribs.style) {
      attribs.style = rewriteCssUrls(attribs.style, effectiveBaseUrl, makeAssetUrl);
    }

    if (attribs.integrity !== undefined) delete attribs.integrity;
    if (attribs.crossorigin !== undefined) delete attribs.crossorigin;
  }

  const rawTitle = firstTitleEl ? $(firstTitleEl).text().trim() : '';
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
    `},true);` +
    `document.addEventListener('click',function(ev){` +
    `if(ev.defaultPrevented||ev.button!==0||ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey)return;` +
    `var el=ev.target&&ev.target.closest?ev.target.closest('a[href],area[href]'):null;` +
    `if(!el||el.hasAttribute('download'))return;` +
    `var tgt=(el.getAttribute('target')||'').toLowerCase();if(tgt&&tgt!=='_self')return;` +
    `var raw=el.getAttribute('href')||'';` +
    `if(raw.indexOf('/proxy?')===0){window.parent.postMessage({type:'HORIZON_PROXY_NAV_START',tabId:cfg.tabId},'*');}` +
    `},false);` +
    `document.addEventListener('submit',function(ev){` +
    `if(ev.defaultPrevented)return;` +
    `var f=ev.target;if(!f||!f.getAttribute)return;` +
    `var act=f.getAttribute('action')||'';` +
    `if(act.indexOf('/proxy')===0){window.parent.postMessage({type:'HORIZON_PROXY_NAV_START',tabId:cfg.tabId},'*');}` +
    `},false);}catch(e){}})();</script>`;

  if (headEl) {
    $(headEl).prepend(dynamicLinkGuardScript);
  } else {
    $.root().prepend(dynamicLinkGuardScript);
  }

  const currentEncryptedToken = encryptMemo(options.baseUrl);
  const metaPayload = safeJsonForInlineScript({
    type: 'HORIZON_PROXY_PAGE_LOADED',
    tabId: options.tabId,
    title,
    displayUrl: options.baseUrl,
    encryptedToken: currentEncryptedToken,
  });

  const bridgeScript = `<script>(function(){try{window.parent.postMessage(${metaPayload},'*');}catch(e){}})();</script>`;
  if (bodyEl) {
    $(bodyEl).append(bridgeScript);
  } else {
    $.root().append(bridgeScript);
  }

  return {
    html: $.html(),
    title,
  };
}
