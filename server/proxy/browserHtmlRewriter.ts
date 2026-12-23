import * as cheerio from 'cheerio';
import {
  isAlreadyProxiedPath,
  resolveSafeUrl,
  rewriteCssUrls,
  rewriteUrlPreservingFragment,
} from './cssRewriter.ts';
import { rewriteJavaScriptAst } from './jsRewriter.ts';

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

const SAFE_QUERY_VALUE_RE = /^[A-Za-z0-9_.-]+$/;
function encodeQueryVal(value: string): string {
  if (SAFE_QUERY_VALUE_RE.test(value)) return value;
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function buildBrowserPageUrl(
  sessionId: string,
  tabId: string,
  encryptedToken: string
): string {
  const base = `/browser/page?bsid=${encodeQueryVal(sessionId)}&u=${encodeQueryVal(encryptedToken)}`;
  return tabId ? `${base}&btab=${encodeQueryVal(tabId)}` : base;
}

function buildBrowserFormUrl(
  sessionId: string,
  tabId: string,
  encryptedToken: string
): string {
  const base = `/browser/form?bsid=${encodeQueryVal(sessionId)}&u=${encodeQueryVal(encryptedToken)}`;
  return tabId ? `${base}&btab=${encodeQueryVal(tabId)}` : base;
}

/**
 * Splits srcset carefully so URLs containing commas (e.g., data URIs or CDN resize params)
 * are preserved intact.
 */
function splitSrcsetCandidates(srcset: string): string[] {
  const out: string[] = [];
  let i = 0;
  const len = srcset.length;

  while (i < len) {
    while (i < len && /[\s,]/.test(srcset[i])) i++;
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !/\s/.test(srcset[i])) i++;
    let url = srcset.slice(urlStart, i);

    // Trailing comma without descriptor means end of candidate
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
      if (url) out.push(url);
      continue;
    }

    while (i < len && /\s/.test(srcset[i])) i++;
    const descStart = i;
    while (i < len && srcset[i] !== ',') i++;
    const desc = srcset.slice(descStart, i).trim();
    if (i < len && srcset[i] === ',') i++;

    out.push(desc ? `${url} ${desc}` : url);
  }
  return out;
}

function rewriteSrcset(
  srcset: string,
  effectiveBaseUrl: string,
  rewriteAsset: (resolvedUrl: string) => string
): string {
  return splitSrcsetCandidates(srcset)
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) return '';
      const firstSpace = trimmed.search(/\s/);
      const rawUrl = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
      const descriptor = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();
      if (isAlreadyProxiedPath(rawUrl)) return trimmed;
      const resolved = resolveSafeUrl(rawUrl, effectiveBaseUrl);
      if (!resolved) return '';
      const proxied = resolved.startsWith('data:')
        ? resolved
        : rewriteUrlPreservingFragment(resolved, rewriteAsset);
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
  return `<script data-horizon-shim="1">(function(){
  if (window.__horizonShimInstalled) return;
  window.__horizonShimInstalled = true;
  try {
    var CFG = ${cfgJson};
    var ORIGIN = CFG.proxyOrigin || '';
    var PROXY_FETCH_URL = ORIGIN + '/browser/fetch';
    var PROXY_RESOLVE_URL = ORIGIN + '/browser/resolve';
    var PROXY_EVENTS_URL = ORIGIN + '/browser/events';
    var PROXY_WS_ORIGIN = ORIGIN ? ORIGIN.replace(/^http/i, 'ws') : '';
    var origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
    var OrigXHR = window.XMLHttpRequest;
    var OrigWS = window.WebSocket;
    var OrigES = window.EventSource;
    var OrigSetAttr = Element.prototype.setAttribute;
    var OrigSetAttrNS = Element.prototype.setAttributeNS;
    var rewrittenNodes = typeof WeakSet === 'function' ? new WeakSet() : null;

    // 0. Provide isolated in-memory Storage & document.cookie inside opaque-origin sandbox
    function makeMemoryStorage() {
      var store = Object.create(null);
      return {
        get length() { return Object.keys(store).length; },
        key: function(i) { var k = Object.keys(store); return i >= 0 && i < k.length ? k[i] : null; },
        getItem: function(k) { var s = String(k); return Object.prototype.hasOwnProperty.call(store, s) ? store[s] : null; },
        setItem: function(k, v) { store[String(k)] = String(v); },
        removeItem: function(k) { delete store[String(k)]; },
        clear: function() { store = Object.create(null); }
      };
    }
    function ensureStorage(name) {
      try {
        var s = window[name];
        if (s && typeof s.getItem === 'function') return;
      } catch (_e) {}
      try {
        var mem = makeMemoryStorage();
        Object.defineProperty(window, name, {
          configurable: true,
          enumerable: true,
          get: function() { return mem; }
        });
      } catch (_e) {}
    }
    ensureStorage('localStorage');
    ensureStorage('sessionStorage');
    try {
      void document.cookie;
    } catch (_e) {
      try {
        var memCookies = Object.create(null);
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          enumerable: true,
          get: function() {
            var pairs = [];
            var keys = Object.keys(memCookies);
            for (var i = 0; i < keys.length; i++) {
              pairs.push(keys[i] + '=' + memCookies[keys[i]]);
            }
            return pairs.join('; ');
          },
          set: function(val) {
            var str = String(val || '');
            var first = str.split(';')[0];
            var eq = first.indexOf('=');
            if (eq === -1) return;
            var k = first.slice(0, eq).trim();
            var v = first.slice(eq + 1).trim();
            if (!k) return;
            if (/;\\s*max-age\\s*=\\s*-?\\d+/i.test(str) && Number((str.match(/;\\s*max-age\\s*=\\s*(-?\\d+)/i) || [])[1]) <= 0) {
              delete memCookies[k];
            } else {
              memCookies[k] = v;
            }
          }
        });
      } catch (_e2) {}
    }

    // Safely handle sandboxed opaque-origin throws on caches, navigator.serviceWorker, and MessageEvent.origin
    try {
      void window.caches;
    } catch (_eCaches) {
      try {
        Object.defineProperty(window, 'caches', {
          configurable: true,
          enumerable: true,
          get: function() { return undefined; }
        });
      } catch (_eCaches2) {}
    }

    var swStub = {
      controller: null,
      ready: new Promise(function(){}),
      register: function() {
        return Promise.reject(new DOMException('Service Worker is not supported inside the Horizon proxy sandbox.', 'SecurityError'));
      },
      getRegistration: function() { return Promise.resolve(undefined); },
      getRegistrations: function() { return Promise.resolve([]); },
      startMessages: function() {},
      addEventListener: function() {},
      removeEventListener: function() {},
      dispatchEvent: function() { return false; }
    };
    try {
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        enumerable: true,
        get: function() { return swStub; }
      });
    } catch (_eSw1) {
      try {
        if (typeof Navigator !== 'undefined' && Navigator.prototype) {
          Object.defineProperty(Navigator.prototype, 'serviceWorker', {
            configurable: true,
            enumerable: true,
            get: function() { return swStub; }
          });
        }
      } catch (_eSw2) {}
    }

    try {
      if (typeof MessageEvent !== 'undefined' && MessageEvent.prototype) {
        var meOriginDesc = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'origin');
        if (meOriginDesc && meOriginDesc.get && meOriginDesc.configurable) {
          Object.defineProperty(MessageEvent.prototype, 'origin', {
            configurable: true,
            enumerable: meOriginDesc.enumerable,
            get: function() {
              var raw = meOriginDesc.get.call(this);
              return raw === 'null' ? 'https://sandbox.invalid' : raw;
            }
          });
        }
      }
    } catch (_eMe) {}

    var PROXY_ENDPOINT_RE = /^\\/(?:browser\\/(?:page|asset|resolve|form|download|fetch|events|ws)|proxy(?:\\/asset)?)(?:[?#]|$)/i;
    function isProxyPath(urlStr) {
      if (!urlStr) return true;
      var s = String(urlStr).trim();
      if (PROXY_ENDPOINT_RE.test(s)) return true;
      if (ORIGIN && s.indexOf(ORIGIN + '/') === 0 && PROXY_ENDPOINT_RE.test(s.slice(ORIGIN.length))) return true;
      if (PROXY_WS_ORIGIN && s.indexOf(PROXY_WS_ORIGIN + '/browser/ws') === 0) return true;
      return false;
    }

    function resolveUpstream(raw) {
      try {
        if (raw == null) return null;
        var s = String(raw).trim();
        if (!s || s.charAt(0) === '#') return null;
        if (/^(javascript|vbscript|data|blob|about|mailto|tel|sms):/i.test(s)) return null;
        if (isProxyPath(s)) return null;
        if (ORIGIN && s.indexOf(ORIGIN + '/') === 0) {
          s = s.slice(ORIGIN.length);
        }
        var abs = new URL(s, CFG.baseUrl).toString();
        if (/^https?:\\/\\//i.test(abs)) return abs;
      } catch (_e) {}
      return null;
    }

    function resolveWsUpstream(raw) {
      try {
        if (!raw) return null;
        var s = String(raw).trim();
        if (!s || isProxyPath(s)) return null;
        var base = CFG.baseUrl.replace(/^http/i, 'ws');
        var abs = new URL(s, base).toString();
        if (/^https?:\\/\\//i.test(abs)) abs = abs.replace(/^http/i, 'ws');
        if (/^wss?:\\/\\//i.test(abs)) return abs;
      } catch (_e) {}
      return null;
    }

    function makeResolveUrl(kind, rawUrl) {
      var abs = resolveUpstream(rawUrl);
      if (!abs) return rawUrl;
      var hashIdx = abs.indexOf('#');
      var basePart = hashIdx === -1 ? abs : abs.slice(0, hashIdx);
      var fragPart = hashIdx === -1 ? '' : abs.slice(hashIdx);
      var sep = PROXY_RESOLVE_URL + '?bsid=' + encodeURIComponent(CFG.sessionId) +
        '&kind=' + encodeURIComponent(kind) +
        '&url=' + encodeURIComponent(basePart);
      if (kind === 'asset' || kind === 'download') sep += '&direct=1';
      else if (kind === 'page' && CFG.tabId) sep += '&btab=' + encodeURIComponent(CFG.tabId);
      return sep + fragPart;
    }

    function makeWsProxyUrl(rawUrl) {
      var abs = resolveWsUpstream(rawUrl);
      if (!abs || !PROXY_WS_ORIGIN) return null;
      return PROXY_WS_ORIGIN + '/browser/ws?bsid=' + encodeURIComponent(CFG.sessionId) +
        '&url=' + encodeURIComponent(abs);
    }

    function makeEventSourceProxyUrl(rawUrl, lastEventId) {
      var abs = resolveUpstream(rawUrl);
      if (!abs) return null;
      var out = PROXY_EVENTS_URL + '?bsid=' + encodeURIComponent(CFG.sessionId) +
        '&url=' + encodeURIComponent(abs);
      if (lastEventId) out += '&lastEventId=' + encodeURIComponent(lastEventId);
      return out;
    }

    function postParent(payload) {
      try { window.parent.postMessage(payload, '*'); } catch (_e) {}
    }

    window.__horizonRewriteAssetUrl = function(raw) {
      if (typeof raw !== 'string') return raw;
      return makeResolveUrl('asset', raw);
    };
    window.__horizonNavAssign = function(raw) {
      var abs = resolveUpstream(raw);
      if (abs) postParent({ type: 'HORIZON_BROWSER_NAV_REQUEST', tabId: CFG.tabId, url: abs });
      else if (typeof raw === 'string' && raw.charAt(0) === '#') {
        try { window.location.hash = raw; } catch (_e) {}
      }
      return abs;
    };
    window.__horizonNavReplace = function(raw) {
      var abs = resolveUpstream(raw);
      if (abs) postParent({ type: 'HORIZON_BROWSER_NAV_REQUEST', tabId: CFG.tabId, url: abs, replace: true });
      return abs;
    };

    function headersToObj(hdrs) {
      var out = {};
      if (!hdrs) return out;
      try {
        if (typeof Headers !== 'undefined' && hdrs instanceof Headers) {
          hdrs.forEach(function(v, k){ out[k] = v; });
        } else if (Array.isArray(hdrs)) {
          for (var i = 0; i < hdrs.length; i++) {
            var p = hdrs[i];
            if (p && p.length >= 2) out[String(p[0])] = String(p[1]);
          }
        } else if (typeof hdrs === 'object') {
          var keys = Object.keys(hdrs);
          for (var j = 0; j < keys.length; j++) out[keys[j]] = String(hdrs[keys[j]]);
        }
      } catch (_e) {}
      return out;
    }

    function mergeHeaders(baseObj, overrideObj) {
      var out = {};
      var lowerMap = {};
      function addAll(src) {
        var ks = Object.keys(src || {});
        for (var i = 0; i < ks.length; i++) {
          var k = ks[i];
          var l = k.toLowerCase();
          if (lowerMap[l]) delete out[lowerMap[l]];
          lowerMap[l] = k;
          out[k] = src[k];
        }
      }
      addAll(baseObj);
      addAll(overrideObj);
      return out;
    }

    function encodeFetchMetaHeader(val) {
      return encodeURIComponent(JSON.stringify(val));
    }

    function decodeProxyHeaders(raw) {
      if (!raw) return {};
      try { return JSON.parse(decodeURIComponent(raw)); } catch (_e) {}
      try { return JSON.parse(raw); } catch (_e) {}
      return {};
    }

    function isNoBodyStatus(status) {
      return status === 101 || status === 204 || status === 205 || status === 304;
    }

    function prepareRawBody(body, headersObj) {
      if (body == null) return Promise.resolve({ body: undefined, headers: headersObj });
      var hasCT = Object.keys(headersObj).some(function(k){ return k.toLowerCase() === 'content-type'; });
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        // Let the browser generate multipart/form-data boundary natively
        Object.keys(headersObj).forEach(function(k){
          if (k.toLowerCase() === 'content-type') delete headersObj[k];
        });
        return Promise.resolve({ body: body, headers: headersObj });
      }
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        if (!hasCT) headersObj['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
        return Promise.resolve({ body: body.toString(), headers: headersObj });
      }
      if (typeof Blob !== 'undefined' && body instanceof Blob) {
        if (!hasCT && body.type) headersObj['Content-Type'] = body.type;
        return Promise.resolve({ body: body, headers: headersObj });
      }
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        return Promise.resolve({ body: body, headers: headersObj });
      }
      if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
        return new Response(body).arrayBuffer().then(function(buf){
          return { body: buf, headers: headersObj };
        });
      }
      if (typeof body === 'string') {
        if (!hasCT) headersObj['Content-Type'] = 'text/plain;charset=UTF-8';
        return Promise.resolve({ body: body, headers: headersObj });
      }
      if (!hasCT) headersObj['Content-Type'] = 'text/plain;charset=UTF-8';
      return Promise.resolve({ body: String(body), headers: headersObj });
    }

    function executeProxyFetch(absUrl, method, headersObj, rawBody, signal) {
      var upperMethod = String(method || 'GET').toUpperCase();
      var sendBody = upperMethod === 'GET' || upperMethod === 'HEAD' ? undefined : rawBody;
      return prepareRawBody(sendBody, mergeHeaders({}, headersObj)).then(function(prepared){
        var proxyHeaders = {
          'X-Horizon-Session': CFG.sessionId,
          'X-Horizon-Url': absUrl,
          'X-Horizon-Method': upperMethod,
          'X-Horizon-Headers': encodeFetchMetaHeader(prepared.headers),
        };
        if (prepared.body !== undefined && !(typeof FormData !== 'undefined' && prepared.body instanceof FormData)) {
          proxyHeaders['Content-Type'] = 'application/octet-stream';
        }
        var fetchInit = {
          method: 'POST',
          headers: proxyHeaders,
          signal: signal,
        };
        if (prepared.body !== undefined) {
          fetchInit.body = prepared.body;
        }
        return origFetch(PROXY_FETCH_URL, fetchInit);
      }).then(function(transportRes){
        if (transportRes.headers.get('X-Horizon-Proxy-Error') === '1') {
          return transportRes.json().catch(function(){ return { error: 'Proxy fetch failed' }; }).then(function(errObj){
            throw new TypeError((errObj && errObj.error) || 'Proxy fetch failed');
          });
        }
        var status = Number.parseInt(transportRes.headers.get('X-Horizon-Status') || String(transportRes.status || 200), 10);
        var statusText = transportRes.headers.get('X-Horizon-Status-Text') || '';
        var finalUrl = transportRes.headers.get('X-Horizon-Final-Url') || absUrl;
        var decodedHdrs = decodeProxyHeaders(transportRes.headers.get('X-Horizon-Headers'));
        return {
          transportRes: transportRes,
          status: status,
          statusText: statusText,
          finalUrl: finalUrl,
          headers: decodedHdrs,
          noBody: upperMethod === 'HEAD' || isNoBodyStatus(status),
        };
      });
    }

    // 1. Intercept window.fetch -> binary streaming /browser/fetch (no Base64 overhead)
    if (origFetch) {
      window.fetch = function(input, init) {
        var isReqObj = typeof Request !== 'undefined' && input instanceof Request;
        var rawUrl = isReqObj ? input.url : (typeof input === 'string' ? input : (input && input.href ? input.href : String(input || '')));
        var absUrl = resolveUpstream(rawUrl);
        if (!absUrl) return origFetch(input, init);

        var method = ((init && init.method) || (isReqObj ? input.method : 'GET') || 'GET').toUpperCase();
        var mergedHeaders = mergeHeaders(
          isReqObj ? headersToObj(input.headers) : {},
          init && init.headers ? headersToObj(init.headers) : {}
        );
        var signal = (init && init.signal) || (isReqObj ? input.signal : undefined);

        var bodyPromise;
        if (init && init.body !== undefined) {
          bodyPromise = Promise.resolve(init.body);
        } else if (isReqObj && method !== 'GET' && method !== 'HEAD') {
          try {
            bodyPromise = input.clone().arrayBuffer();
          } catch (_e) {
            bodyPromise = Promise.resolve(undefined);
          }
        } else {
          bodyPromise = Promise.resolve(undefined);
        }

        return bodyPromise.then(function(rawBody){
          return executeProxyFetch(absUrl, method, mergedHeaders, rawBody, signal);
        }).then(function(meta){
          var respHeaders = new Headers();
          Object.keys(meta.headers).forEach(function(k){
            try { respHeaders.append(k, meta.headers[k]); } catch (_e) {}
          });
          var responseBody = meta.noBody ? null : meta.transportRes.body;
          var resp = new Response(responseBody, {
            status: meta.status,
            statusText: meta.statusText,
            headers: respHeaders,
          });
          try {
            Object.defineProperty(resp, 'url', { value: meta.finalUrl, configurable: true });
          } catch (_e) {}
          return resp;
        });
      };
    }

    // 2. Intercept XMLHttpRequest -> streaming /browser/fetch with full events/responseType/abort/timeout
    if (OrigXHR && origFetch) {
      function makeProgressEvent(type, loaded, total) {
        try {
          if (typeof ProgressEvent === 'function') {
            return new ProgressEvent(type, {
              lengthComputable: total > 0,
              loaded: loaded,
              total: total > 0 ? total : 0,
            });
          }
        } catch (_e) {}
        return { type: type, target: null, lengthComputable: total > 0, loaded: loaded, total: total > 0 ? total : 0 };
      }

      function ProxiedXHR() {
        var self = this;
        var _method = 'GET';
        var _url = '';
        var _headers = {};
        var _useProxy = false;
        var _native = new OrigXHR();
        var _respHeaders = {};
        var _controller = null;
        var _timeoutTimer = null;
        var _overrideMime = '';
        var _aborted = false;

        this.readyState = 0;
        this.status = 0;
        this.statusText = '';
        this.responseText = '';
        this.response = '';
        this.responseType = '';
        this.responseURL = '';
        this.timeout = 0;
        this.withCredentials = false;
        this.onreadystatechange = null;
        this.onloadstart = null;
        this.onprogress = null;
        this.onload = null;
        this.onerror = null;
        this.onabort = null;
        this.ontimeout = null;
        this.onloadend = null;

        var uploadListeners = {};
        this.upload = {
          onloadstart: null,
          onprogress: null,
          onload: null,
          onerror: null,
          onabort: null,
          ontimeout: null,
          onloadend: null,
          addEventListener: function(type, fn) {
            if (!uploadListeners[type]) uploadListeners[type] = [];
            uploadListeners[type].push(fn);
          },
          removeEventListener: function(type, fn) {
            if (uploadListeners[type]) uploadListeners[type] = uploadListeners[type].filter(function(f){ return f !== fn; });
          }
        };
        function emitUpload(type, ev) {
          var evt = ev || makeProgressEvent(type, 0, 0);
          var handler = self.upload['on' + type];
          if (typeof handler === 'function') {
            try { handler.call(self.upload, evt); } catch (_e) {}
          }
          var list = (uploadListeners[type] || []).slice();
          for (var i = 0; i < list.length; i++) {
            try { list[i].call(self.upload, evt); } catch (_e) {}
          }
        }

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
        function emit(type, ev) {
          var evt = ev || { type: type, target: self };
          var handler = self['on' + type];
          if (typeof handler === 'function') {
            try { handler.call(self, evt); } catch (_e) {}
          }
          var list = (listeners[type] || []).slice();
          for (var i = 0; i < list.length; i++) {
            try { list[i].call(self, evt); } catch (_e) {}
          }
        }
        function clearTimer() {
          if (_timeoutTimer) { clearTimeout(_timeoutTimer); _timeoutTimer = null; }
        }

        this.open = function(method, url, asyncFlag) {
          clearTimer();
          _aborted = false;
          _method = String(method || 'GET').toUpperCase();
          var absUrl = resolveUpstream(url);
          if (absUrl && asyncFlag === false) {
            throw new DOMException('Synchronous XMLHttpRequest is not supported through the Horizon proxy.', 'NetworkError');
          }
          if (absUrl) {
            _useProxy = true;
            _url = absUrl;
            _headers = {};
            _respHeaders = {};
            self.status = 0;
            self.statusText = '';
            self.responseURL = '';
            self.response = self.responseType === 'text' || self.responseType === '' ? '' : null;
            self.responseText = '';
            self.readyState = 1;
            emit('readystatechange');
          } else {
            _useProxy = false;
            _native.open(method, url, asyncFlag !== false);
          }
        };

        this.setRequestHeader = function(name, value) {
          if (_useProxy) {
            var k = String(name);
            var existingKey = Object.keys(_headers).find(function(ek){ return ek.toLowerCase() === k.toLowerCase(); });
            if (existingKey) _headers[existingKey] = _headers[existingKey] + ', ' + String(value);
            else _headers[k] = String(value);
          } else {
            _native.setRequestHeader(name, value);
          }
        };

        this.overrideMimeType = function(mime) {
          _overrideMime = String(mime || '');
          if (!_useProxy && typeof _native.overrideMimeType === 'function') {
            _native.overrideMimeType(mime);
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
          if (!_useProxy) { _native.abort(); return; }
          if (_aborted) return;
          _aborted = true;
          clearTimer();
          if (_controller) { try { _controller.abort(); } catch (_e) {} }
          self.status = 0;
          self.readyState = 4;
          emit('readystatechange');
          emit('abort', makeProgressEvent('abort', 0, 0));
          emit('loadend', makeProgressEvent('loadend', 0, 0));
        };

        this.send = function(body) {
          if (!_useProxy) {
            _native.timeout = self.timeout;
            _native.responseType = self.responseType;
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
            _native.onloadstart = function(e){ emit('loadstart', e); };
            _native.onprogress = function(e){ emit('progress', e); };
            _native.onload = function(e){ emit('load', e); };
            _native.onerror = function(e){ emit('error', e); };
            _native.onabort = function(e){ emit('abort', e); };
            _native.ontimeout = function(e){ emit('timeout', e); };
            _native.onloadend = function(e){ emit('loadend', e); };
            _native.send(body);
            return;
          }

          _controller = typeof AbortController === 'function' ? new AbortController() : null;
          var timedOut = false;
          if (self.timeout > 0) {
            _timeoutTimer = setTimeout(function(){
              timedOut = true;
              if (_controller) { try { _controller.abort(); } catch (_e) {} }
              self.status = 0;
              self.readyState = 4;
              emit('readystatechange');
              emit('timeout', makeProgressEvent('timeout', 0, 0));
              emit('loadend', makeProgressEvent('loadend', 0, 0));
            }, self.timeout);
          }

          emit('loadstart', makeProgressEvent('loadstart', 0, 0));

          executeProxyFetch(_url, _method, _headers, body, _controller ? _controller.signal : undefined)
            .then(function(meta){
              if (_aborted || timedOut) return;
              _respHeaders = meta.headers || {};
              self.status = meta.status;
              self.statusText = meta.statusText;
              self.responseURL = meta.finalUrl || _url;
              self.readyState = 2;
              emit('readystatechange');

              var declaredTotal = Number.parseInt(self.getResponseHeader('content-length') || '0', 10) || 0;
              if (meta.noBody || !meta.transportRes.body) {
                return { bytes: new Uint8Array(0), total: 0 };
              }

              var reader = meta.transportRes.body.getReader();
              var chunks = [];
              var loaded = 0;
              self.readyState = 3;
              function pump() {
                return reader.read().then(function(res){
                  if (_aborted || timedOut) return null;
                  if (res.done) return { chunks: chunks, loaded: loaded, total: declaredTotal };
                  chunks.push(res.value);
                  loaded += res.value.byteLength;
                  emit('readystatechange');
                  emit('progress', makeProgressEvent('progress', loaded, declaredTotal));
                  return pump();
                });
              }
              return pump().then(function(done){
                if (!done) return null;
                var merged = new Uint8Array(done.loaded);
                var offset = 0;
                for (var i = 0; i < done.chunks.length; i++) {
                  merged.set(done.chunks[i], offset);
                  offset += done.chunks[i].byteLength;
                }
                return { bytes: merged, total: done.total };
              });
            })
            .then(function(result){
              if (!result || _aborted || timedOut) return;
              clearTimer();
              if (body != null) {
                emitUpload('load', makeProgressEvent('load', 0, 0));
                emitUpload('loadend', makeProgressEvent('loadend', 0, 0));
              }
              var bytes = result.bytes;
              var contentType = _overrideMime || self.getResponseHeader('content-type') || 'application/octet-stream';
              var rt = self.responseType || '';
              var text = '';
              if (rt === '' || rt === 'text' || rt === 'json' || rt === 'document') {
                text = new TextDecoder('utf-8').decode(bytes);
              }
              if (rt === '' || rt === 'text') {
                self.responseText = text;
                self.response = text;
              } else if (rt === 'arraybuffer') {
                self.responseText = '';
                self.response = bytes.buffer;
              } else if (rt === 'blob') {
                self.responseText = '';
                self.response = new Blob([bytes], { type: contentType });
              } else if (rt === 'json') {
                self.responseText = '';
                try { self.response = JSON.parse(text); } catch (_e) { self.response = null; }
              } else if (rt === 'document') {
                self.responseText = '';
                try {
                  var mime = contentType.split(';')[0].trim().toLowerCase();
                  var parserType = mime.indexOf('xml') !== -1 ? 'application/xml' : 'text/html';
                  self.response = new DOMParser().parseFromString(text, parserType);
                } catch (_e) {
                  self.response = null;
                }
              } else {
                self.responseText = '';
                self.response = bytes.buffer;
              }
              self.readyState = 4;
              emit('readystatechange');
              emit('load', makeProgressEvent('load', bytes.byteLength, result.total || bytes.byteLength));
              emit('loadend', makeProgressEvent('loadend', bytes.byteLength, result.total || bytes.byteLength));
            })
            .catch(function(){
              if (_aborted || timedOut) return;
              clearTimer();
              self.status = 0;
              self.readyState = 4;
              emit('readystatechange');
              emit('error', makeProgressEvent('error', 0, 0));
              emit('loadend', makeProgressEvent('loadend', 0, 0));
            });
        };
      }
      ProxiedXHR.UNSENT = 0;
      ProxiedXHR.OPENED = 1;
      ProxiedXHR.HEADERS_RECEIVED = 2;
      ProxiedXHR.LOADING = 3;
      ProxiedXHR.DONE = 4;
      window.XMLHttpRequest = ProxiedXHR;
    }

    // 3. Intercept WebSocket -> wss/ws relay via /browser/ws
    if (OrigWS && PROXY_WS_ORIGIN) {
      function ProxiedWebSocket(url, protocols) {
        var proxiedUrl = makeWsProxyUrl(url);
        if (!proxiedUrl) {
          throw new DOMException('Invalid or restricted WebSocket URL', 'SecurityError');
        }
        return protocols !== undefined ? new OrigWS(proxiedUrl, protocols) : new OrigWS(proxiedUrl);
      }
      ProxiedWebSocket.CONNECTING = 0;
      ProxiedWebSocket.OPEN = 1;
      ProxiedWebSocket.CLOSING = 2;
      ProxiedWebSocket.CLOSED = 3;
      ProxiedWebSocket.prototype = OrigWS.prototype;
      window.WebSocket = ProxiedWebSocket;
    }

    // 4. Intercept EventSource (SSE) -> streaming relay via /browser/events
    if (OrigES) {
      function ProxiedEventSource(url, init) {
        var proxiedUrl = makeEventSourceProxyUrl(url, '');
        if (!proxiedUrl) {
          throw new DOMException('Invalid or restricted EventSource URL', 'SecurityError');
        }
        var instance = new OrigES(proxiedUrl, init);
        return instance;
      }
      ProxiedEventSource.CONNECTING = 0;
      ProxiedEventSource.OPEN = 1;
      ProxiedEventSource.CLOSED = 2;
      ProxiedEventSource.prototype = OrigES.prototype;
      window.EventSource = ProxiedEventSource;
    }

    // 5. Intercept window.open -> keep popups inside the proxy browser with safe stub
    window.open = function(url) {
      var absUrl = resolveUpstream(url);
      if (absUrl) {
        postParent({ type: 'HORIZON_BROWSER_OPEN', tabId: CFG.tabId, url: absUrl });
      }
      return {
        closed: false,
        opener: window,
        focus: function(){},
        blur: function(){},
        close: function(){ this.closed = true; },
        postMessage: function(){},
      };
    };

    // 6. Intercept dynamic setAttribute / setAttributeNS for URL-bearing attributes & dynamic CSS
    var ASSET_ATTRS = { src: 1, poster: 1, data: 1, 'data-src': 1 };
    var PAGE_ATTRS = { href: 1, formaction: 1 };
    var scriptOrigSrcMap = typeof WeakMap === 'function' ? new WeakMap() : null;

    function rewriteCssInline(val) {
      var s = String(val || '');
      if (s.indexOf('url(') === -1 && s.indexOf('@import') === -1) return s;
      s = s.replace(/@import\\s+(["'])([^"']+)\\1/gi, function(m, q, rawPath){
        if (!rawPath || isProxyPath(rawPath) || /^data:/i.test(rawPath)) return m;
        var abs = resolveUpstream(rawPath);
        if (!abs) return '/* blocked-import */';
        return '@import ' + q + makeResolveUrl('asset', abs) + q;
      });
      return s.replace(/url\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)"'\\s]+))\\s*\\)/gi, function(m, dq, sq, bare){
        var raw = (dq || sq || bare || '').trim();
        if (!raw || raw.charAt(0) === '#' || isProxyPath(raw) || /^data:/i.test(raw)) return m;
        var abs = resolveUpstream(raw);
        if (!abs) return 'url("about:blank")';
        return 'url("' + makeResolveUrl('asset', abs) + '")';
      });
    }

    function rewriteSrcsetClient(val) {
      return String(val || '').split(',').map(function(part){
        var t = part.trim();
        if (!t) return '';
        var sp = t.search(/\\s/);
        var u = sp === -1 ? t : t.slice(0, sp);
        var d = sp === -1 ? '' : t.slice(sp + 1).trim();
        if (isProxyPath(u) || /^data:/i.test(u)) return t;
        var nu = makeResolveUrl('asset', u);
        return d ? nu + ' ' + d : nu;
      }).filter(Boolean).join(', ');
    }

    function transformAttrForElement(el, name, value) {
      if (value == null) return value;
      var lower = String(name || '').toLowerCase();
      var valStr = String(value);
      if (!valStr || isProxyPath(valStr)) return valStr;
      var tag = (el && el.tagName ? el.tagName : '').toUpperCase();

      if (lower === 'srcset' || lower === 'data-srcset') {
        return rewriteSrcsetClient(valStr);
      }
      if (lower === 'style') {
        return rewriteCssInline(valStr);
      }
      if (ASSET_ATTRS[lower]) {
        if (tag === 'IFRAME' || tag === 'FRAME') return makeResolveUrl('page', valStr);
        if (tag === 'SCRIPT' && lower === 'src') {
          var absScript = resolveUpstream(valStr);
          if (absScript && scriptOrigSrcMap) scriptOrigSrcMap.set(el, absScript);
        }
        return makeResolveUrl('asset', valStr);
      }
      if (PAGE_ATTRS[lower]) {
        if (tag === 'LINK' || tag === 'USE' || tag === 'IMAGE') return makeResolveUrl('asset', valStr);
        if (tag === 'A' && el.hasAttribute && el.hasAttribute('download')) return makeResolveUrl('download', valStr);
        return makeResolveUrl('page', valStr);
      }
      if (lower === 'xlink:href' && (tag === 'USE' || tag === 'IMAGE')) {
        return makeResolveUrl('asset', valStr);
      }
      if (lower === 'action' && tag === 'FORM') {
        var absForm = resolveUpstream(valStr);
        if (absForm && el.setAttribute) {
          OrigSetAttr.call(el, 'data-horizon-action', absForm);
        }
        return makeResolveUrl('page', valStr);
      }
      return valStr;
    }

    Element.prototype.setAttribute = function(name, value) {
      var nextVal = transformAttrForElement(this, name, value);
      return OrigSetAttr.call(this, name, nextVal);
    };
    if (OrigSetAttrNS) {
      Element.prototype.setAttributeNS = function(ns, name, value) {
        var nextVal = transformAttrForElement(this, name, value);
        return OrigSetAttrNS.call(this, ns, name, nextVal);
      };
    }

    // 7. Intercept common property setters (.src, .href, .srcset, .poster, .action) & preserve original script.src for Webpack publicPath
    function patchUrlProp(ctor, prop, kindFn) {
      if (!ctor || !ctor.prototype) return;
      var desc = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
      if (!desc || !desc.set || !desc.get || !desc.configurable) return;
      Object.defineProperty(ctor.prototype, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: function(){ return desc.get.call(this); },
        set: function(val){
          var kind = typeof kindFn === 'function' ? kindFn(this) : kindFn;
          var next = val;
          if (typeof val === 'string' && val && !isProxyPath(val)) {
            next = kind === 'srcset' ? rewriteSrcsetClient(val) : makeResolveUrl(kind, val);
          }
          return desc.set.call(this, next);
        }
      });
    }
    patchUrlProp(typeof HTMLImageElement !== 'undefined' ? HTMLImageElement : null, 'src', 'asset');
    patchUrlProp(typeof HTMLImageElement !== 'undefined' ? HTMLImageElement : null, 'srcset', 'srcset');
    if (typeof HTMLScriptElement !== 'undefined' && HTMLScriptElement.prototype) {
      var scriptSrcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
      if (scriptSrcDesc && scriptSrcDesc.get && scriptSrcDesc.set && scriptSrcDesc.configurable) {
        Object.defineProperty(HTMLScriptElement.prototype, 'src', {
          configurable: true,
          enumerable: scriptSrcDesc.enumerable,
          get: function() {
            if (scriptOrigSrcMap && scriptOrigSrcMap.has(this)) {
              return scriptOrigSrcMap.get(this);
            }
            if (this.getAttribute) {
              var origAttr = this.getAttribute('data-horizon-orig-src');
              if (origAttr) return origAttr;
            }
            return scriptSrcDesc.get.call(this);
          },
          set: function(val) {
            if (typeof val === 'string') {
              if (!val) {
                if (scriptOrigSrcMap) scriptOrigSrcMap.delete(this);
                return scriptSrcDesc.set.call(this, val);
              }
              if (!isProxyPath(val)) {
                var absScript = resolveUpstream(val);
                if (absScript && scriptOrigSrcMap) scriptOrigSrcMap.set(this, absScript);
                return scriptSrcDesc.set.call(this, makeResolveUrl('asset', val));
              }
            }
            return scriptSrcDesc.set.call(this, val);
          }
        });
      }
    }
    patchUrlProp(typeof HTMLLinkElement !== 'undefined' ? HTMLLinkElement : null, 'href', 'asset');
    patchUrlProp(typeof HTMLIFrameElement !== 'undefined' ? HTMLIFrameElement : null, 'src', 'page');
    patchUrlProp(typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement : null, 'src', 'asset');
    patchUrlProp(typeof HTMLSourceElement !== 'undefined' ? HTMLSourceElement : null, 'src', 'asset');
    patchUrlProp(typeof HTMLSourceElement !== 'undefined' ? HTMLSourceElement : null, 'srcset', 'srcset');
    patchUrlProp(typeof HTMLVideoElement !== 'undefined' ? HTMLVideoElement : null, 'poster', 'asset');
    patchUrlProp(typeof HTMLAnchorElement !== 'undefined' ? HTMLAnchorElement : null, 'href', function(el){
      return el && el.hasAttribute && el.hasAttribute('download') ? 'download' : 'page';
    });

    // 7b. Rewrite dynamic CSS rules & inline style declarations (e.g. Emotion/CSS-in-JS insertRule)
    try {
      if (typeof CSSStyleSheet !== 'undefined' && CSSStyleSheet.prototype) {
        if (typeof CSSStyleSheet.prototype.insertRule === 'function') {
          var origInsertRule = CSSStyleSheet.prototype.insertRule;
          CSSStyleSheet.prototype.insertRule = function(rule, index) {
            var nextRule = typeof rule === 'string' ? rewriteCssInline(rule) : rule;
            return index !== undefined ? origInsertRule.call(this, nextRule, index) : origInsertRule.call(this, nextRule);
          };
        }
        if (typeof CSSStyleSheet.prototype.replaceSync === 'function') {
          var origReplaceSync = CSSStyleSheet.prototype.replaceSync;
          CSSStyleSheet.prototype.replaceSync = function(text) {
            return origReplaceSync.call(this, typeof text === 'string' ? rewriteCssInline(text) : text);
          };
        }
        if (typeof CSSStyleSheet.prototype.replace === 'function') {
          var origReplace = CSSStyleSheet.prototype.replace;
          CSSStyleSheet.prototype.replace = function(text) {
            return origReplace.call(this, typeof text === 'string' ? rewriteCssInline(text) : text);
          };
        }
      }
      if (typeof CSSStyleDeclaration !== 'undefined' && CSSStyleDeclaration.prototype) {
        if (typeof CSSStyleDeclaration.prototype.setProperty === 'function') {
          var origSetProp = CSSStyleDeclaration.prototype.setProperty;
          CSSStyleDeclaration.prototype.setProperty = function(prop, val, priority) {
            var nextVal = typeof val === 'string' ? rewriteCssInline(val) : val;
            return origSetProp.call(this, prop, nextVal, priority);
          };
        }
        var cssTextDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText');
        if (cssTextDesc && cssTextDesc.set && cssTextDesc.get && cssTextDesc.configurable) {
          Object.defineProperty(CSSStyleDeclaration.prototype, 'cssText', {
            configurable: true,
            enumerable: cssTextDesc.enumerable,
            get: function() { return cssTextDesc.get.call(this); },
            set: function(val) {
              return cssTextDesc.set.call(this, typeof val === 'string' ? rewriteCssInline(val) : val);
            }
          });
        }
      }
      if (typeof Node !== 'undefined' && Node.prototype) {
        var origAppendChild = Node.prototype.appendChild;
        var origInsertBefore = Node.prototype.insertBefore;
        var textContentDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
        if (typeof origAppendChild === 'function') {
          Node.prototype.appendChild = function(child) {
            if (this && this.tagName === 'STYLE' && child && child.nodeType === 3 && child.nodeValue) {
              var rw = rewriteCssInline(child.nodeValue);
              if (rw !== child.nodeValue) child.nodeValue = rw;
            }
            return origAppendChild.call(this, child);
          };
        }
        if (typeof origInsertBefore === 'function') {
          Node.prototype.insertBefore = function(child, ref) {
            if (this && this.tagName === 'STYLE' && child && child.nodeType === 3 && child.nodeValue) {
              var rw = rewriteCssInline(child.nodeValue);
              if (rw !== child.nodeValue) child.nodeValue = rw;
            }
            return origInsertBefore.call(this, child, ref);
          };
        }
        if (textContentDesc && textContentDesc.set && textContentDesc.get && textContentDesc.configurable) {
          Object.defineProperty(Node.prototype, 'textContent', {
            configurable: true,
            enumerable: textContentDesc.enumerable,
            get: function() { return textContentDesc.get.call(this); },
            set: function(val) {
              if (this && this.tagName === 'STYLE' && typeof val === 'string') {
                return textContentDesc.set.call(this, rewriteCssInline(val));
              }
              return textContentDesc.set.call(this, val);
            }
          });
        }
      }
    } catch (_eCssHook) {}

    // 8. MutationObserver to rewrite dynamically injected HTML nodes without infinite loops
    var TARGET_ATTR_MAP = {
      src: 1, href: 1, srcset: 1, 'data-src': 1, 'data-srcset': 1,
      poster: 1, data: 1, formaction: 1, style: 1
    };
    function sanitizeAndRewriteElement(el) {
      if (!el || el.nodeType !== 1) return;
      if (rewrittenNodes && rewrittenNodes.has(el)) return;
      if (el.hasAttributes && !el.hasAttributes()) {
        if (rewrittenNodes) rewrittenNodes.add(el);
        return;
      }
      if (el.hasAttribute && el.hasAttribute('data-horizon-shim')) return;
      var rawAttrs = el.attributes;
      if (rawAttrs && rawAttrs.length) {
        var updates = null;
        for (var i = 0; i < rawAttrs.length; i++) {
          var attrName = rawAttrs[i].name;
          if (!TARGET_ATTR_MAP[attrName]) continue;
          var cur = rawAttrs[i].value;
          if (!cur || isProxyPath(cur)) continue;
          var next = transformAttrForElement(el, attrName, cur);
          if (next && next !== cur) {
            if (!updates) updates = [];
            updates.push(attrName, next);
          }
        }
        if (updates) {
          for (var j = 0; j < updates.length; j += 2) {
            OrigSetAttr.call(el, updates[j], updates[j + 1]);
          }
        }
      }
      if (el.tagName === 'STYLE' && el.textContent) {
        var rwStyleText = rewriteCssInline(el.textContent);
        if (rwStyleText !== el.textContent) el.textContent = rwStyleText;
      }
      if (rewrittenNodes) rewrittenNodes.add(el);
    }

    if (typeof MutationObserver === 'function' && document.documentElement) {
      var TARGET_ATTR_SELECTOR = 'style,[src],[href],[srcset],[data-src],[data-srcset],[poster],[data],[formaction],[style]';
      var observer = new MutationObserver(function(mutations){
        var scannedRoots = [];
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          if (m.type === 'childList' && m.addedNodes) {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var n = m.addedNodes[j];
              if (!n) continue;
              if (n.nodeType === 3 && n.parentElement && n.parentElement.tagName === 'STYLE' && n.nodeValue) {
                var rwTxt = rewriteCssInline(n.nodeValue);
                if (rwTxt !== n.nodeValue) n.nodeValue = rwTxt;
                continue;
              }
              if (n.nodeType !== 1) continue;
              var alreadyCovered = false;
              for (var s = 0; s < scannedRoots.length; s++) {
                if (scannedRoots[s].contains(n)) { alreadyCovered = true; break; }
              }
              if (alreadyCovered) continue;
              sanitizeAndRewriteElement(n);
              if (n.firstElementChild && n.querySelectorAll) {
                scannedRoots.push(n);
                var desc = n.querySelectorAll(TARGET_ATTR_SELECTOR);
                for (var k = 0; k < desc.length; k++) sanitizeAndRewriteElement(desc[k]);
              }
            }
          }
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    // 9. Intercept dynamically created/modified <a href> / <area href> clicks
    document.addEventListener('click', function(ev) {
      var el = ev.target && ev.target.closest ? ev.target.closest('a[href],area[href]') : null;
      if (!el) return;
      var raw = el.getAttribute('href') || '';
      if (!raw || raw.charAt(0) === '#' || isProxyPath(raw)) return;
      var absUrl = resolveUpstream(raw);
      if (absUrl) {
        ev.preventDefault();
        if (el.hasAttribute('download')) {
          window.location.assign(makeResolveUrl('download', absUrl));
        } else {
          postParent({ type: 'HORIZON_BROWSER_NAV_REQUEST', tabId: CFG.tabId, url: absUrl });
        }
      }
    }, true);

    // 10. Guard forms cleanly (both dynamic forms and SSR GET forms with data-horizon-action, preserving DOM structure)
    document.addEventListener('submit', function(ev) {
      var form = ev.target;
      if (!form || !form.getAttribute) return;
      var submitter = ev.submitter;
      var method = String(
        (submitter && submitter.getAttribute && submitter.getAttribute('formmethod')) ||
        form.getAttribute('method') || 'GET'
      ).toUpperCase();
      var submitterAction = submitter && submitter.getAttribute ? submitter.getAttribute('formaction') : '';
      if (submitterAction && isProxyPath(submitterAction)) return;
      var rawFormAttr = form.getAttribute('action') || '';
      if (!submitterAction && method === 'POST' && isProxyPath(rawFormAttr)) return;
      var horizonAction = form.getAttribute('data-horizon-action') || '';
      var rawAction = submitterAction || (method === 'GET' && horizonAction) || rawFormAttr || '';
      if (!submitterAction && !horizonAction && isProxyPath(rawAction)) return;
      var absUrl = resolveUpstream(rawAction || CFG.baseUrl);
      if (!absUrl) return;
      ev.preventDefault();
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

    // Notify parent immediately when rewritten /browser/page links or forms begin navigating
    document.addEventListener('click', function(ev) {
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      var el = ev.target && ev.target.closest ? ev.target.closest('a[href],area[href]') : null;
      if (!el || el.hasAttribute('download')) return;
      var target = (el.getAttribute('target') || '').toLowerCase();
      if (target && target !== '_self') return;
      var raw = el.getAttribute('href') || '';
      if (raw.indexOf('/browser/page?') === 0 || raw.indexOf(ORIGIN + '/browser/page?') === 0) {
        postParent({ type: 'HORIZON_BROWSER_NAV_START', tabId: CFG.tabId });
      }
    }, false);
    document.addEventListener('submit', function(ev) {
      if (ev.defaultPrevented) return;
      var form = ev.target;
      if (!form || !form.getAttribute) return;
      var submitter = ev.submitter;
      var action = (submitter && submitter.getAttribute && submitter.getAttribute('formaction')) || form.getAttribute('action') || '';
      if (action.indexOf('/browser/form') === 0 || action.indexOf(ORIGIN + '/browser/form') === 0 || action.indexOf('/browser/page') === 0 || action.indexOf(ORIGIN + '/browser/page') === 0) {
        postParent({ type: 'HORIZON_BROWSER_NAV_START', tabId: CFG.tabId });
      }
    }, false);

    // 11. Safely track SPA history.pushState / replaceState / hashchange without opaque-origin crashes
    if (window.history) {
      var wrapHistory = function(name) {
        var orig = window.history[name];
        if (typeof orig !== 'function') return;
        window.history[name] = function(state, title, url) {
          var prevUrl = CFG.baseUrl;
          var nextAbs = null;
          if (typeof url === 'string' && url) {
            nextAbs = resolveUpstream(url);
            if (nextAbs) {
              CFG.baseUrl = nextAbs;
              postParent({
                type: 'HORIZON_BROWSER_URL_UPDATE',
                tabId: CFG.tabId,
                displayUrl: nextAbs
              });
            }
          }
          var ret;
          try { ret = orig.call(window.history, state, title, undefined); } catch (_e) {}
          if (nextAbs && prevUrl) {
            try {
              var prevHash = new URL(prevUrl).hash;
              var nextHash = new URL(nextAbs).hash;
              if (prevHash !== nextHash && typeof window.dispatchEvent === 'function') {
                var evt = typeof HashChangeEvent === 'function'
                  ? new HashChangeEvent('hashchange', { oldURL: prevUrl, newURL: nextAbs })
                  : new Event('hashchange');
                window.dispatchEvent(evt);
              }
            } catch (_eh) {}
          }
          return ret;
        };
      };
      wrapHistory('pushState');
      wrapHistory('replaceState');
    }

    // 12. Route navigator.sendBeacon through /browser/fetch (keepalive) so SPAs don't leak direct requests
    if (origFetch && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon = function(rawUrl, data) {
        try {
          var target = resolveUpstream(String(rawUrl || ''));
          if (!target || !PROXY_FETCH_URL) return false;
          var headers = {
            'X-Horizon-Session': CFG.sessionId,
            'X-Horizon-Url': target,
            'X-Horizon-Method': 'POST'
          };
          if (typeof data === 'string') {
            headers['Content-Type'] = 'text/plain;charset=UTF-8';
          } else if (data && typeof data === 'object' && typeof data.type === 'string' && data.type) {
            headers['Content-Type'] = data.type;
          }
          origFetch(PROXY_FETCH_URL, {
            method: 'POST',
            headers: headers,
            body: data || undefined,
            keepalive: true,
            credentials: 'same-origin'
          }).catch(function(){});
          return true;
        } catch (_eb) {
          return false;
        }
      };
    }
  } catch (_err) {}
})();</script>`;
}

const NON_JS_SCRIPT_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'importmap',
  'speculationrules',
  'text/template',
  'text/x-template',
  'text/html',
]);

type BrowserCheerioDocument = NonNullable<ReturnType<cheerio.CheerioAPI['root']>['0']>;
type BrowserCheerioChildNode = BrowserCheerioDocument['children'][number];
type BrowserDomElement = Extract<BrowserCheerioChildNode, { tagName: string }>;

function collectBrowserDomElements(root: BrowserCheerioDocument | undefined): BrowserDomElement[] {
  const out: BrowserDomElement[] = [];
  if (!root || !Array.isArray(root.children)) {
    return out;
  }
  const stack: BrowserCheerioChildNode[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    stack.push(root.children[i]);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'tag' || node.type === 'script' || node.type === 'style') {
      out.push(node as BrowserDomElement);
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

const BROWSER_SRC_TAGS = new Set([
  'img',
  'script',
  'source',
  'video',
  'audio',
  'track',
  'embed',
  'input',
]);

export function rewriteBrowserHtmlDocument(
  rawHtml: string,
  options: BrowserHtmlRewriteOptions
): BrowserHtmlRewriteResult {
  const $ = cheerio.load(rawHtml);
  const elements = collectBrowserDomElements($.root()[0]);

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

  const urlEncodedSid = encodeQueryVal(options.sessionId);
  const urlEncodedTabSuffix = options.tabId ? `&btab=${encodeQueryVal(options.tabId)}` : '';
  const assetPrefix = `/browser/asset?bsid=${urlEncodedSid}&u=`;
  const pagePrefix = `/browser/page?bsid=${urlEncodedSid}&u=`;
  const downloadPrefix = `/browser/download?bsid=${urlEncodedSid}&u=`;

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

  const downloadUrlMemo = new Map<string, string>();
  const makeDownloadUrl = (resolvedUrl: string): string => {
    let url = downloadUrlMemo.get(resolvedUrl);
    if (url === undefined) {
      url = `${downloadPrefix}${encodeQueryVal(encryptMemo(resolvedUrl))}`;
      if (downloadUrlMemo.size < 2000) downloadUrlMemo.set(resolvedUrl, url);
    }
    return url;
  };

  const escSid = escapeHtmlAttr(options.sessionId);
  const escTab = options.tabId ? escapeHtmlAttr(options.tabId) : '';

  let headEl: BrowserDomElement | null = null;
  let bodyEl: BrowserDomElement | null = null;
  let firstTitleEl: BrowserDomElement | null = null;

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

    if ((tag === 'a' || tag === 'area') && attribs.href !== undefined && attribs.href) {
      const trimmed = attribs.href.trim();
      if (trimmed && !trimmed.startsWith('#') && !isAlreadyProxiedPath(trimmed)) {
        const resolved = resolveSafeUrl(trimmed, effectiveBaseUrl);
        if (!resolved || resolved.startsWith('data:')) {
          attribs.href = '#';
          delete attribs.target;
        } else {
          const isDownload = attribs.download !== undefined;
          attribs.href = rewriteUrlPreservingFragment(
            resolved,
            isDownload ? makeDownloadUrl : makePageUrl
          );
          const target = (attribs.target || '').trim().toLowerCase();
          if (target === '_top' || target === '_parent' || target === '_blank') {
            attribs.target = '_self';
          }
        }
      }
    }

    if (
      (tag === 'iframe' || tag === 'frame') &&
      attribs.src !== undefined &&
      attribs.src &&
      !isAlreadyProxiedPath(attribs.src)
    ) {
      const resolved = resolveSafeUrl(attribs.src, effectiveBaseUrl);
      attribs.src =
        !resolved || resolved.startsWith('data:') ? 'about:blank' : makePageUrl(resolved);
    }

    if (
      BROWSER_SRC_TAGS.has(tag) &&
      attribs.src !== undefined &&
      attribs.src &&
      !isAlreadyProxiedPath(attribs.src)
    ) {
      const resolved = resolveSafeUrl(attribs.src, effectiveBaseUrl);
      if (!resolved) {
        delete attribs.src;
      } else if (resolved.startsWith('data:')) {
        attribs.src = resolved;
      } else {
        if (tag === 'script') {
          attribs['data-horizon-orig-src'] = resolved;
        }
        attribs.src = rewriteUrlPreservingFragment(resolved, makeAssetUrl);
      }
    }

    if (
      (tag === 'img' || tag === 'source') &&
      attribs['data-src'] !== undefined &&
      attribs['data-src'] &&
      !isAlreadyProxiedPath(attribs['data-src'])
    ) {
      const resolved = resolveSafeUrl(attribs['data-src'], effectiveBaseUrl);
      if (resolved && !resolved.startsWith('data:')) {
        attribs['data-src'] = rewriteUrlPreservingFragment(resolved, makeAssetUrl);
      }
    }

    if (
      tag === 'video' &&
      attribs.poster !== undefined &&
      attribs.poster &&
      !isAlreadyProxiedPath(attribs.poster)
    ) {
      const resolved = resolveSafeUrl(attribs.poster, effectiveBaseUrl);
      if (!resolved) {
        delete attribs.poster;
      } else if (!resolved.startsWith('data:')) {
        attribs.poster = makeAssetUrl(resolved);
      }
    }

    if (
      tag === 'object' &&
      attribs.data !== undefined &&
      attribs.data &&
      !isAlreadyProxiedPath(attribs.data)
    ) {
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

    if (
      (tag === 'img' || tag === 'source') &&
      attribs['data-srcset'] !== undefined &&
      attribs['data-srcset']
    ) {
      const rewritten = rewriteSrcset(attribs['data-srcset'], effectiveBaseUrl, makeAssetUrl);
      if (rewritten) attribs['data-srcset'] = rewritten;
    }

    if (tag === 'use' || tag === 'image') {
      for (const attr of ['href', 'xlink:href']) {
        const val = attribs[attr];
        if (!val || val.trim().startsWith('#') || isAlreadyProxiedPath(val)) continue;
        const resolved = resolveSafeUrl(val, effectiveBaseUrl);
        if (!resolved) continue;
        attribs[attr] = resolved.startsWith('data:')
          ? resolved
          : rewriteUrlPreservingFragment(resolved, makeAssetUrl);
      }
    }

    if (tag === 'link' && attribs.href !== undefined && attribs.href) {
      const rel = (attribs.rel || '').toLowerCase();
      if (rel.includes('manifest') || rel.includes('preconnect') || rel.includes('dns-prefetch')) {
        $(el).remove();
        continue;
      }
      if (!isAlreadyProxiedPath(attribs.href)) {
        const resolved = resolveSafeUrl(attribs.href, effectiveBaseUrl);
        if (!resolved) {
          $(el).remove();
          continue;
        }
        attribs.href = resolved.startsWith('data:')
          ? resolved
          : rewriteUrlPreservingFragment(resolved, makeAssetUrl);
      }
    }

    if ((tag === 'button' || tag === 'input') && attribs.formaction !== undefined) {
      const raw = attribs.formaction;
      if (raw && !isAlreadyProxiedPath(raw)) {
        const resolved = resolveSafeUrl(raw, effectiveBaseUrl);
        if (!resolved || resolved.startsWith('data:')) {
          delete attribs.formaction;
        } else {
          const enc = encryptMemo(resolved);
          const fm = (attribs.formmethod || 'get').trim().toLowerCase();
          attribs.formaction =
            fm === 'post'
              ? buildBrowserFormUrl(options.sessionId, options.tabId, enc)
              : buildBrowserPageUrl(options.sessionId, options.tabId, enc);
        }
      }
    }

    if (tag === 'form') {
      const method = (attribs.method || 'get').trim().toLowerCase();
      const rawAction = attribs.action || effectiveBaseUrl;
      if (!isAlreadyProxiedPath(rawAction)) {
        const resolved = resolveSafeUrl(rawAction, effectiveBaseUrl);
        if (!resolved || resolved.startsWith('data:')) {
          attribs.action = '#';
        } else {
          const encryptedAction = encryptMemo(resolved);
          delete attribs.target;

          if (method === 'post') {
            attribs.method = 'post';
            attribs.action = buildBrowserFormUrl(options.sessionId, options.tabId, encryptedAction);
          } else {
            attribs.method = 'get';
            attribs.action = '/browser/page';
            attribs['data-horizon-action'] = resolved;
          }
        }
      }
    }

    if (
      tag === 'script' &&
      attribs.src === undefined &&
      attribs['data-horizon-shim'] === undefined &&
      attribs['data-horizon-rewritten'] === undefined
    ) {
      const rawType = (attribs.type || '').trim().toLowerCase();
      if (!rawType || !NON_JS_SCRIPT_TYPES.has(rawType)) {
        const inlineCode = $(el).html();
        if (inlineCode) {
          const rewritten = rewriteJavaScriptAst(inlineCode, {
            baseUrl: effectiveBaseUrl,
            buildAssetUrl: makeAssetUrl,
            mode: rawType === 'module' ? 'module' : 'auto',
          });
          if (rewritten.modified) {
            $(el).text(rewritten.code);
            attribs['data-horizon-rewritten'] = '1';
          }
        }
      }
    }

    if (tag === 'style') {
      const css = $(el).html();
      if (css) $(el).html(rewriteCssUrls(css, effectiveBaseUrl, makeAssetUrl));
    }

    if (attribs.style !== undefined && attribs.style) {
      attribs.style = rewriteCssUrls(attribs.style, effectiveBaseUrl, makeAssetUrl);
    }

    if (attribs.integrity !== undefined) delete attribs.integrity;
    if (attribs.crossorigin !== undefined) delete attribs.crossorigin;
  }

  const rawTitle = firstTitleEl ? $(firstTitleEl).text().trim() : '';
  const title = rawTitle || effectiveBaseUrl;

  const shim = buildRuntimeShimScript({
    sessionId: options.sessionId,
    tabId: options.tabId,
    baseUrl: effectiveBaseUrl,
    proxyOrigin: options.proxyOrigin,
  });

  if (headEl) {
    $(headEl).prepend(shim);
  } else {
    $.root().prepend(shim);
  }

  const metaPayload = safeJsonForInlineScript({
    type: 'HORIZON_BROWSER_PAGE_LOADED',
    tabId: options.tabId,
    title,
    displayUrl: options.baseUrl,
  });
  const bridgeScript = `<script data-horizon-shim="1">(function(){try{window.parent.postMessage(${metaPayload},'*');}catch(e){}})();</script>`;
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
