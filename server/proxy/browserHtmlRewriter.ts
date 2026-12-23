import * as cheerio from 'cheerio';
import { resolveSafeUrl, rewriteCssUrls } from './cssRewriter.ts';

export interface BrowserHtmlRewriteOptions {
  baseUrl: string;
  sessionId: string;
  tabId: string;
  proxyOrigin: string;
  encryptTargetUrl: (targetUrl: string) => string;
}

export interface BrowserHtmlRewriteResult {
  html: string;
  title: string;
}

function buildBrowserPageUrl(
  sessionId: string,
  tabId: string,
  encryptedToken: string
): string {
  const params = new URLSearchParams({ bsid: sessionId, u: encryptedToken });
  if (tabId) params.set('btab', tabId);
  return `/browser/page?${params.toString()}`;
}

function buildBrowserFormUrl(
  sessionId: string,
  tabId: string,
  encryptedToken: string
): string {
  const params = new URLSearchParams({ bsid: sessionId, u: encryptedToken });
  if (tabId) params.set('btab', tabId);
  return `/browser/form?${params.toString()}`;
}

function buildBrowserAssetUrl(sessionId: string, encryptedToken: string): string {
  const params = new URLSearchParams({ bsid: sessionId, u: encryptedToken });
  return `/browser/asset?${params.toString()}`;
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

function buildRuntimeShimScript(cfg: {
  sessionId: string;
  tabId: string;
  baseUrl: string;
  proxyOrigin: string;
}): string {
  const cfgJson = safeJsonForInlineScript(cfg);
  return `<script>(function(){
  try {
    var CFG = ${cfgJson};
    var PROXY_REQ_URL = (CFG.proxyOrigin || '') + '/browser/request';
    var origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
    var OrigXHR = window.XMLHttpRequest;

    function isProxyPath(urlStr) {
      if (!urlStr) return true;
      if (urlStr.indexOf('/browser/') === 0) return true;
      if (CFG.proxyOrigin && urlStr.indexOf(CFG.proxyOrigin + '/browser/') === 0) return true;
      return false;
    }

    function resolveUpstream(raw) {
      try {
        if (!raw) return null;
        var s = String(raw).trim();
        if (!s || s.charAt(0) === '#') return null;
        if (/^(javascript|vbscript|data|blob|about|mailto|tel):/i.test(s)) return null;
        if (isProxyPath(s)) return null;
        var abs = new URL(s, CFG.baseUrl).toString();
        if (/^https?:\\/\\//i.test(abs)) return abs;
      } catch (_e) {}
      return null;
    }

    function postParent(payload) {
      try { window.parent.postMessage(payload, '*'); } catch (_e) {}
    }

    function bytesToBase64(bytes) {
      var bin = '';
      var chunk = 0x8000;
      for (var i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    }

    function base64ToBytes(b64) {
      if (!b64) return new Uint8Array(0);
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    function encodeBody(body) {
      if (body == null) return Promise.resolve({ bodyBase64: '', contentType: '' });
      if (typeof body === 'string') {
        return Promise.resolve({
          bodyBase64: bytesToBase64(new TextEncoder().encode(body)),
          contentType: 'text/plain;charset=UTF-8'
        });
      }
      if (body instanceof URLSearchParams) {
        return Promise.resolve({
          bodyBase64: bytesToBase64(new TextEncoder().encode(body.toString())),
          contentType: 'application/x-www-form-urlencoded;charset=UTF-8'
        });
      }
      if (body instanceof ArrayBuffer) {
        return Promise.resolve({ bodyBase64: bytesToBase64(new Uint8Array(body)), contentType: '' });
      }
      if (ArrayBuffer.isView(body)) {
        return Promise.resolve({
          bodyBase64: bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)),
          contentType: ''
        });
      }
      if (typeof Blob !== 'undefined' && body instanceof Blob) {
        return body.arrayBuffer().then(function(buf){
          return { bodyBase64: bytesToBase64(new Uint8Array(buf)), contentType: body.type || '' };
        });
      }
      return Promise.resolve({
        bodyBase64: bytesToBase64(new TextEncoder().encode(String(body))),
        contentType: 'text/plain;charset=UTF-8'
      });
    }

    function headersToObj(hdrs) {
      var out = {};
      if (!hdrs) return out;
      if (typeof Headers !== 'undefined' && hdrs instanceof Headers) {
        hdrs.forEach(function(v, k){ out[k] = v; });
      } else if (Array.isArray(hdrs)) {
        hdrs.forEach(function(pair){ if (pair && pair.length >= 2) out[String(pair[0])] = String(pair[1]); });
      } else if (typeof hdrs === 'object') {
        Object.keys(hdrs).forEach(function(k){ out[k] = String(hdrs[k]); });
      }
      return out;
    }

    // 1. Intercept window.fetch -> route via backend /browser/request
    if (origFetch) {
      window.fetch = function(input, init) {
        var rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        var absUrl = resolveUpstream(rawUrl);
        if (!absUrl) return origFetch(input, init);

        var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        var hdrs = headersToObj((init && init.headers) || (input && input.headers));
        var rawBody = init && init.body !== undefined ? init.body : undefined;

        return encodeBody(rawBody).then(function(encoded){
          if (encoded.contentType && !Object.keys(hdrs).some(function(k){ return k.toLowerCase() === 'content-type'; })) {
            hdrs['Content-Type'] = encoded.contentType;
          }
          return origFetch(PROXY_REQ_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bsid: CFG.sessionId,
              url: absUrl,
              method: method,
              headers: hdrs,
              bodyBase64: encoded.bodyBase64
            })
          });
        }).then(function(res){
          return res.json();
        }).then(function(data){
          if (!data || !data.ok) {
            throw new TypeError((data && data.error) || 'Proxy fetch failed');
          }
          var bytes = base64ToBytes(data.bodyBase64);
          var respHeaders = new Headers(data.headers || {});
          var noBodyStatus = data.status === 204 || data.status === 205 || data.status === 304;
          return new Response(noBodyStatus ? null : bytes, {
            status: data.status || 200,
            statusText: data.statusText || '',
            headers: respHeaders
          });
        });
      };
    }

    // 2. Intercept XMLHttpRequest -> route via backend /browser/request
    if (OrigXHR && origFetch) {
      function ProxiedXHR() {
        var self = this;
        var _method = 'GET';
        var _url = '';
        var _headers = {};
        var _useProxy = false;
        var _native = new OrigXHR();
        var _respHeaders = {};

        this.readyState = 0;
        this.status = 0;
        this.statusText = '';
        this.responseText = '';
        this.response = '';
        this.responseType = '';
        this.responseURL = '';
        this.onreadystatechange = null;
        this.onload = null;
        this.onerror = null;
        this.onloadend = null;

        var listeners = {};
        this.addEventListener = function(type, fn) {
          if (!listeners[type]) listeners[type] = [];
          listeners[type].push(fn);
          if (!_useProxy) _native.addEventListener(type, fn);
        };
        this.removeEventListener = function(type, fn) {
          if (listeners[type]) listeners[type] = listeners[type].filter(function(f){ return f !== fn; });
          if (!_useProxy) _native.removeEventListener(type, fn);
        };
        function emit(type) {
          var handler = self['on' + type];
          if (typeof handler === 'function') {
            try { handler.call(self, { type: type, target: self }); } catch (_e) {}
          }
          (listeners[type] || []).forEach(function(fn){
            try { fn.call(self, { type: type, target: self }); } catch (_e) {}
          });
        }

        this.open = function(method, url, asyncFlag) {
          _method = String(method || 'GET').toUpperCase();
          var absUrl = resolveUpstream(url);
          if (absUrl && asyncFlag !== false) {
            _useProxy = true;
            _url = absUrl;
            _headers = {};
            _respHeaders = {};
            self.readyState = 1;
            emit('readystatechange');
          } else {
            _useProxy = false;
            _native.open(method, url, asyncFlag !== false);
          }
        };

        this.setRequestHeader = function(name, value) {
          if (_useProxy) {
            _headers[String(name)] = String(value);
          } else {
            _native.setRequestHeader(name, value);
          }
        };

        this.getResponseHeader = function(name) {
          if (!_useProxy) return _native.getResponseHeader(name);
          var lower = String(name || '').toLowerCase();
          var keys = Object.keys(_respHeaders);
          for (var i = 0; i < keys.length; i++) {
            if (keys[i].toLowerCase() === lower) return _respHeaders[keys[i]];
          }
          return null;
        };

        this.getAllResponseHeaders = function() {
          if (!_useProxy) return _native.getAllResponseHeaders();
          return Object.keys(_respHeaders).map(function(k){ return k + ': ' + _respHeaders[k]; }).join('\\r\\n');
        };

        this.abort = function() {
          if (!_useProxy) _native.abort();
        };

        this.send = function(body) {
          if (!_useProxy) {
            _native.onreadystatechange = function() {
              self.readyState = _native.readyState;
              self.status = _native.status;
              self.statusText = _native.statusText;
              self.responseURL = _native.responseURL;
              if (_native.readyState === 4) {
                self.response = _native.response;
                try { self.responseText = _native.responseText; } catch (_e) {}
              }
              emit('readystatechange');
            };
            _native.onload = function(){ emit('load'); };
            _native.onerror = function(){ emit('error'); };
            _native.onloadend = function(){ emit('loadend'); };
            _native.send(body);
            return;
          }

          encodeBody(body).then(function(encoded){
            if (encoded.contentType && !Object.keys(_headers).some(function(k){ return k.toLowerCase() === 'content-type'; })) {
              _headers['Content-Type'] = encoded.contentType;
            }
            return origFetch(PROXY_REQ_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                bsid: CFG.sessionId,
                url: _url,
                method: _method,
                headers: _headers,
                bodyBase64: encoded.bodyBase64
              })
            });
          }).then(function(res){
            return res.json();
          }).then(function(data){
            if (!data || !data.ok) throw new Error((data && data.error) || 'Proxy XHR failed');
            var bytes = base64ToBytes(data.bodyBase64);
            var text = new TextDecoder('utf-8').decode(bytes);
            _respHeaders = data.headers || {};
            self.status = data.status || 200;
            self.statusText = data.statusText || '';
            self.responseURL = data.finalUrl || _url;
            self.responseText = text;
            if (self.responseType === 'arraybuffer') self.response = bytes.buffer;
            else if (self.responseType === 'json') { try { self.response = JSON.parse(text); } catch (_e) { self.response = null; } }
            else self.response = text;
            self.readyState = 4;
            emit('readystatechange');
            emit('load');
            emit('loadend');
          }).catch(function(){
            self.status = 0;
            self.readyState = 4;
            emit('readystatechange');
            emit('error');
            emit('loadend');
          });
        };
      }
      window.XMLHttpRequest = ProxiedXHR;
    }

    // 3. Intercept window.open -> keep popups inside the proxy browser
    window.open = function(url) {
      var absUrl = resolveUpstream(url);
      if (absUrl) {
        postParent({ type: 'HORIZON_BROWSER_OPEN', tabId: CFG.tabId, url: absUrl });
      }
      return null;
    };

    // 4. Intercept dynamically created/modified <a href> / <area href> clicks
    document.addEventListener('click', function(ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('a[href],area[href]') : null;
      if (!el) return;
      var raw = el.getAttribute('href') || '';
      if (!raw || raw.charAt(0) === '#' || isProxyPath(raw)) return;
      var absUrl = resolveUpstream(raw);
      if (absUrl) {
        ev.preventDefault();
        postParent({ type: 'HORIZON_BROWSER_NAV_REQUEST', tabId: CFG.tabId, url: absUrl });
      }
    }, true);

    // 5. Guard dynamic forms whose action was set via JS without hitting /browser/form
    document.addEventListener('submit', function(ev) {
      var form = ev.target;
      if (!form || !form.getAttribute) return;
      var action = form.getAttribute('action') || '';
      if (isProxyPath(action)) return;
      var absUrl = resolveUpstream(action || CFG.baseUrl);
      if (!absUrl) return;
      ev.preventDefault();
      var method = String(form.getAttribute('method') || 'GET').toUpperCase();
      if (method === 'GET') {
        try {
          var targetObj = new URL(absUrl);
          var fd = new FormData(form);
          fd.forEach(function(v, k){ if (typeof v === 'string') targetObj.searchParams.append(k, v); });
          postParent({ type: 'HORIZON_BROWSER_NAV_REQUEST', tabId: CFG.tabId, url: targetObj.toString() });
        } catch (_e) {}
      } else {
        postParent({ type: 'HORIZON_BROWSER_NAV_REQUEST', tabId: CFG.tabId, url: absUrl });
      }
    }, true);

    // 6. Safely track SPA history.pushState / replaceState without opaque-origin crashes
    if (window.history) {
      var wrapHistory = function(name) {
        var orig = window.history[name];
        window.history[name] = function(state, title, url) {
          if (typeof url === 'string' && url) {
            var nextAbs = resolveUpstream(url);
            if (nextAbs) {
              CFG.baseUrl = nextAbs;
              postParent({
                type: 'HORIZON_BROWSER_URL_UPDATE',
                tabId: CFG.tabId,
                displayUrl: nextAbs
              });
            }
          }
          try { return orig.call(window.history, state, title, undefined); } catch (_e) {}
        };
      };
      wrapHistory('pushState');
      wrapHistory('replaceState');
    }
  } catch (_err) {}
})();</script>`;
}

export function rewriteBrowserHtmlDocument(
  rawHtml: string,
  options: BrowserHtmlRewriteOptions
): BrowserHtmlRewriteResult {
  const $ = cheerio.load(rawHtml);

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
          const proxied = buildBrowserPageUrl(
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
    buildBrowserAssetUrl(options.sessionId, options.encryptTargetUrl(resolvedUrl));

  const makePageUrl = (resolvedUrl: string): string =>
    buildBrowserPageUrl(options.sessionId, options.tabId, options.encryptTargetUrl(resolvedUrl));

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
    const target = ($(el).attr('target') || '').trim().toLowerCase();
    if (target === '_top' || target === '_parent' || target === '_blank') {
      $(el).attr('target', '_self');
    }
  });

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

  $('img[data-src]').each((_idx, el) => {
    const dataSrc = $(el).attr('data-src');
    if (!dataSrc) return;
    const resolved = resolveSafeUrl(dataSrc, effectiveBaseUrl);
    if (resolved && !resolved.startsWith('data:')) {
      $(el).attr('data-src', makeAssetUrl(resolved));
    }
  });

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

  $('img[srcset], source[srcset]').each((_idx, el) => {
    const srcset = $(el).attr('srcset');
    if (!srcset) return;
    const rewritten = rewriteSrcset(srcset, effectiveBaseUrl, makeAssetUrl);
    if (rewritten) $(el).attr('srcset', rewritten);
    else $(el).removeAttr('srcset');
  });

  $('link[href]').each((_idx, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    const rel = ($(el).attr('rel') || '').toLowerCase();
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

  // Rewrite BOTH GET and POST forms through /browser/page or /browser/form
  $('form').each((_idx, el) => {
    const method = ($(el).attr('method') || 'get').trim().toLowerCase();
    const rawAction = $(el).attr('action') || effectiveBaseUrl;
    const resolved = resolveSafeUrl(rawAction, effectiveBaseUrl);
    if (!resolved || resolved.startsWith('data:')) {
      $(el).attr('action', '#');
      return;
    }

    const encryptedAction = options.encryptTargetUrl(resolved);
    $(el).removeAttr('target');
    $(el).find('input[name="bsid"], input[name="u"], input[name="btab"]').remove();

    if (method === 'post') {
      $(el).attr('method', 'post');
      $(el).attr('action', buildBrowserFormUrl(options.sessionId, options.tabId, encryptedAction));
    } else {
      $(el).attr('method', 'get');
      $(el).attr('action', '/browser/page');
      const escSid = cheerio.load('')('<div>').text(options.sessionId).html() || '';
      const escEnc = cheerio.load('')('<div>').text(encryptedAction).html() || '';
      const escTab = cheerio.load('')('<div>').text(options.tabId).html() || '';
      $(el).prepend(
        `<input type="hidden" name="bsid" value="${escSid}" />` +
          `<input type="hidden" name="u" value="${escEnc}" />` +
          (options.tabId ? `<input type="hidden" name="btab" value="${escTab}" />` : '')
      );
    }
  });

  $('style').each((_idx, el) => {
    const css = $(el).html();
    if (css) $(el).html(rewriteCssUrls(css, effectiveBaseUrl, makeAssetUrl));
  });

  $('[style]').each((_idx, el) => {
    const inlineStyle = $(el).attr('style');
    if (inlineStyle) $(el).attr('style', rewriteCssUrls(inlineStyle, effectiveBaseUrl, makeAssetUrl));
  });

  $('[integrity]').removeAttr('integrity');
  $('[crossorigin]').removeAttr('crossorigin');

  const rawTitle = $('title').first().text().trim();
  const title = rawTitle || effectiveBaseUrl;

  const shim = buildRuntimeShimScript({
    sessionId: options.sessionId,
    tabId: options.tabId,
    baseUrl: effectiveBaseUrl,
    proxyOrigin: options.proxyOrigin,
  });

  if ($('head').length > 0) {
    $('head').prepend(shim);
  } else {
    $.root().prepend(shim);
  }

  const metaPayload = safeJsonForInlineScript({
    type: 'HORIZON_BROWSER_PAGE_LOADED',
    tabId: options.tabId,
    title,
    displayUrl: options.baseUrl,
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
