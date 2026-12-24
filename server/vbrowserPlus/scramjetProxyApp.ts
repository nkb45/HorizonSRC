import { createRequire } from 'node:module';
import path from 'node:path';
import express from 'express';
import { scramjetPath } from '@mercuryworkshop/scramjet/path';
import { controllerPath } from '@mercuryworkshop/scramjet-controller/path';
import { type AppConfig, config as defaultConfig } from '../config.ts';
import { logger } from '../utils/logger.ts';
import { resolveAllowedMainOriginForProxy } from './originHelper.ts';
import {
  buildSelfContainedCodecFunctionsSource,
  generateSessionCodecKeyHex,
} from './urlCodec.ts';
import type { WispTokenManager } from './wispAuth.ts';

const require = createRequire(import.meta.url);
const libcurlEntry = require.resolve('@mercuryworkshop/libcurl-transport');
const libcurlDistPath = path.dirname(libcurlEntry);

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SW_JS = `importScripts('/controller/controller.sw.js');

self.addEventListener('fetch', (event) => {
  if ($scramjetController.shouldRoute(event)) {
    event.respondWith($scramjetController.route(event));
  }
});
`;

const HOST_CSS = `html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #0a0a0a;
}

#vbp-stage {
  position: relative;
  width: 100%;
  height: 100%;
}

.vbp-frame {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
  background: #ffffff;
  display: none;
}

.vbp-frame[data-active="true"] {
  display: block;
}
`;

const SCRAMJET_PLAINTEXT_PARAM_PATTERN =
  /((?:[?&](?:amp;)?|\\u0026))(\$|%24)(io|rfs)=([^&"'`<>\\\s#)]+)/gi.source;

const HOST_JS = `const bootEl = document.getElementById('vbp-boot');
const boot = bootEl ? JSON.parse(bootEl.textContent || '{}') : {};
const EXPECTED_MAIN_ORIGIN = typeof boot.mainOrigin === 'string' ? boot.mainOrigin : '';

const stageEl = document.getElementById('vbp-stage');
let controller = null;
let transport = null;
let activeSessionCodec = null;
let initPromise = null;
let activeTabId = null;
let lastHistoryPushTabId = null;
let refreshTimerId = null;
const framesByTab = new Map();

const SCRAMJET_PLAINTEXT_PARAM_RE = new RegExp(
  ${JSON.stringify(SCRAMJET_PLAINTEXT_PARAM_PATTERN)},
  'gi'
);

function isHttpUrlLike(value) {
  if (typeof value !== 'string') return false;
  const lower = value.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function encryptScramjetSensitiveParamsInUrl(rawUrl, codecEncode) {
  if (!rawUrl || typeof rawUrl !== 'string' || !codecEncode) return rawUrl;
  if (
    !rawUrl.includes('$io=') &&
    !rawUrl.includes('%24io=') &&
    !rawUrl.includes('$rfs=') &&
    !rawUrl.includes('%24rfs=')
  ) {
    return rawUrl;
  }
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const hIdx = rawUrl.indexOf('#', qIdx);
  const before = rawUrl.slice(0, qIdx);
  const search = hIdx === -1 ? rawUrl.slice(qIdx + 1) : rawUrl.slice(qIdx + 1, hIdx);
  const hash = hIdx === -1 ? '' : rawUrl.slice(hIdx);
  const params = new URLSearchParams(search);
  let changed = false;
  if (params.has('$io')) {
    const val = params.get('$io') || '';
    if (isHttpUrlLike(val)) {
      params.delete('$io');
      params.set('$eio', codecEncode(val));
      changed = true;
    }
  }
  if (params.has('$rfs')) {
    const val = params.get('$rfs') || '';
    if (isHttpUrlLike(val)) {
      params.delete('$rfs');
      params.set('$erfs', codecEncode(val));
      changed = true;
    }
  }
  if (!changed) return rawUrl;
  const nextSearch = params.toString();
  return before + (nextSearch ? '?' + nextSearch : '') + hash;
}

function decryptScramjetSensitiveParamsInRequestUrl(rawUrlObj, codecDecode) {
  if (!rawUrlObj || !codecDecode) return rawUrlObj;
  const hasEio = rawUrlObj.searchParams.has('$eio');
  const hasErfs = rawUrlObj.searchParams.has('$erfs');
  if (!hasEio && !hasErfs) return rawUrlObj;
  const nextUrl = new URL(rawUrlObj.href);
  if (hasEio) {
    const enc = nextUrl.searchParams.get('$eio') || '';
    nextUrl.searchParams.delete('$eio');
    if (enc) {
      const dec = codecDecode(enc);
      if (dec && dec !== enc && isHttpUrlLike(dec)) {
        nextUrl.searchParams.set('$io', dec);
      }
    }
  }
  if (hasErfs) {
    const enc = nextUrl.searchParams.get('$erfs') || '';
    nextUrl.searchParams.delete('$erfs');
    if (enc) {
      const dec = codecDecode(enc);
      if (dec && dec !== enc && isHttpUrlLike(dec)) {
        nextUrl.searchParams.set('$rfs', dec);
      }
    }
  }
  return nextUrl;
}

function maskScramjetParamsInText(text, codecEncode) {
  if (!text || typeof text !== 'string' || !codecEncode) return { text, changed: false };
  if (!text.includes('io=') && !text.includes('rfs=')) {
    return { text, changed: false };
  }
  let changed = false;
  const next = text.replace(
    SCRAMJET_PLAINTEXT_PARAM_RE,
    (match, sep, dollarPrefix, paramName, rawVal) => {
      let decoded;
      try {
        decoded = decodeURIComponent(rawVal);
      } catch {
        return match;
      }
      if (!isHttpUrlLike(decoded)) return match;
      changed = true;
      return sep + dollarPrefix + 'e' + paramName.toLowerCase() + '=' + codecEncode(decoded);
    }
  );
  return { text: next, changed };
}

function isRewriteableTextMime(contentType) {
  const ct = (contentType || '').toLowerCase();
  return (
    ct.includes('text/html') ||
    ct.includes('text/css') ||
    ct.includes('javascript') ||
    ct.includes('ecmascript') ||
    ct.includes('application/xhtml+xml')
  );
}

function wrapFrameFetchHandler(frame) {
  const fh = frame && frame.fetchHandler;
  if (!fh || typeof fh.handleFetch !== 'function' || fh.__horizonWrappedHandleFetch) return;
  const origHandleFetch = fh.handleFetch.bind(fh);
  fh.__horizonWrappedHandleFetch = true;

  fh.handleFetch = async (request) => {
    const codec = activeSessionCodec;
    let nextRequest = request;
    if (codec && request && request.rawUrl) {
      const decryptedUrl = decryptScramjetSensitiveParamsInRequestUrl(request.rawUrl, codec.decode);
      if (decryptedUrl !== request.rawUrl) {
        nextRequest = { ...request, rawUrl: decryptedUrl };
      }
    }

    const res = await origHandleFetch(nextRequest);
    if (!codec || !res || !res.headers) return res;

    const location = res.headers.get('location');
    if (location) {
      const maskedLoc = encryptScramjetSensitiveParamsInUrl(location, codec.encode);
      if (maskedLoc !== location) {
        res.headers.set('location', maskedLoc);
      }
    }

    const linkHeader = res.headers.get('link');
    if (linkHeader && (linkHeader.includes('io=') || linkHeader.includes('rfs='))) {
      const maskedLink = maskScramjetParamsInText(linkHeader, codec.encode);
      if (maskedLink.changed) {
        res.headers.set('link', maskedLink.text);
      }
    }

    if (res.body && isRewriteableTextMime(res.headers.get('content-type'))) {
      if (typeof res.body === 'string') {
        const masked = maskScramjetParamsInText(res.body, codec.encode);
        if (masked.changed) {
          res.body = masked.text;
          res.headers.delete('content-length');
        }
      } else if (res.body instanceof Uint8Array || res.body instanceof ArrayBuffer) {
        const bytes = res.body instanceof Uint8Array ? res.body : new Uint8Array(res.body);
        const decoded = new TextDecoder().decode(bytes);
        const masked = maskScramjetParamsInText(decoded, codec.encode);
        if (masked.changed) {
          const encodedBytes = new TextEncoder().encode(masked.text);
          res.body = res.body instanceof ArrayBuffer ? encodedBytes.buffer : encodedBytes;
          res.headers.delete('content-length');
        }
      }
    }

    return res;
  };
}

function postToParent(payload) {
  if (!EXPECTED_MAIN_ORIGIN || window.parent === window) return;
  window.parent.postMessage(payload, EXPECTED_MAIN_ORIGIN);
}

function getCookieCount() {
  return 0;
}

function scheduleTokenRefresh(expiresAt) {
  if (refreshTimerId !== null) {
    window.clearTimeout(refreshTimerId);
    refreshTimerId = null;
  }
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return;
  const remaining = expiresAt - Date.now();
  const delay = Math.max(10_000, Math.floor(remaining * 0.7));
  refreshTimerId = window.setTimeout(() => {
    refreshTimerId = null;
    postToParent({ type: 'VBP_REQUEST_TOKEN' });
  }, delay);
}

async function waitForActiveServiceWorker(reg) {
  if (reg.active && reg.active.state === 'activated') {
    return reg.active;
  }
  const candidate = reg.installing || reg.waiting || reg.active;
  if (!candidate) {
    throw new Error('Service Worker registration produced no worker instance.');
  }
  if (candidate.state !== 'activated') {
    await new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        reject(new Error('Service Worker activation timed out.'));
      }, 15_000);
      const onChange = () => {
        if (candidate.state === 'activated') {
          window.clearTimeout(timeout);
          candidate.removeEventListener('statechange', onChange);
          resolve();
        } else if (candidate.state === 'redundant') {
          window.clearTimeout(timeout);
          candidate.removeEventListener('statechange', onChange);
          reject(new Error('Service Worker became redundant before activation.'));
        }
      };
      candidate.addEventListener('statechange', onChange);
      if (candidate.state === 'activated') {
        window.clearTimeout(timeout);
        candidate.removeEventListener('statechange', onChange);
        resolve();
      }
    });
  }
  return reg.active || candidate;
}

async function ensureInitialized(wispUrl, expiresAt) {
  if (controller) {
    if (wispUrl) {
      await refreshTransport(wispUrl, expiresAt);
    }
    return;
  }
  if (initPromise) {
    await initPromise;
    return;
  }

  initPromise = (async () => {
    if (!('serviceWorker' in navigator)) {
      throw new Error('Service Workers are not supported in this browser.');
    }
    if (!globalThis.$scramjetController || !globalThis.$scramjet) {
      throw new Error('Scramjet scripts failed to load on proxy origin.');
    }

    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const activeSw = await waitForActiveServiceWorker(reg);
    await navigator.serviceWorker.ready;

    const libcurlMod = await import('/libcurl/index.mjs');
    const LibcurlClient = libcurlMod.LibcurlClient || libcurlMod.default;
    transport = new LibcurlClient({ wisp: wispUrl });
    await transport.init();

    const sessionCodec = {
      encode: __VBP_CODEC_ENCODE__,
      decode: __VBP_CODEC_DECODE__,
    };
    activeSessionCodec = sessionCodec;

    controller = new globalThis.$scramjetController.Controller({
      serviceworker: activeSw,
      transport,
      config: {
        codec: sessionCodec,
      },
    });
    await controller.wait();

    // Disable cookies in HrzScram for security: clear any persisted jar and make future writes no-ops.
    if (controller.cookieJar) {
      try {
        if (typeof controller.cookieJar.clear === 'function') {
          controller.cookieJar.clear();
        }
        if (typeof controller.persistCookies === 'function') {
          await controller.persistCookies();
        }
        controller.cookieJar.setCookies = function () {};
        controller.cookieJar.setCookie = function () {};
        controller.cookieJar.getCookieHeader = function () { return ''; };
        controller.cookieJar.getCookies = function () { return ''; };
        controller.cookieJar.dump = function () { return '{}'; };
        controller.persistCookies = async function () {};
      } catch {
        // Ignore if cookieJar properties are non-writable.
      }
    }

    scheduleTokenRefresh(expiresAt);
    postToParent({
      type: 'VBP_READY',
      cookieCount: getCookieCount(),
    });
  })();

  try {
    await initPromise;
  } catch (err) {
    initPromise = null;
    controller = null;
    transport = null;
    throw err;
  }
}

async function refreshTransport(wispUrl, expiresAt) {
  if (!controller || !wispUrl) return;
  const libcurlMod = await import('/libcurl/index.mjs');
  const LibcurlClient = libcurlMod.LibcurlClient || libcurlMod.default;
  const nextTransport = new LibcurlClient({ wisp: wispUrl });
  await nextTransport.init();
  controller.setTransport(nextTransport);
  transport = nextTransport;
  scheduleTokenRefresh(expiresAt);
}

function setActiveTabVisibility(tabId) {
  activeTabId = tabId;
  for (const [id, entry] of framesByTab.entries()) {
    entry.iframe.dataset.active = id === tabId ? 'true' : 'false';
  }
}

function extractFallbackDecodedUrl(frame, iframe) {
  try {
    const loc = iframe.contentWindow?.location;
    const rawPath = loc?.pathname || '';
    const rawHash = loc?.hash ? loc.hash.slice(1) : '';
    const prefix = frame.prefix || '/~/sj/';
    if (rawPath.startsWith(prefix)) {
      const encoded = rawPath.slice(prefix.length);
      if (encoded) {
        const decodeFn = controller?.config?.codec?.decode || decodeURIComponent;
        const decodedBase = decodeFn(encoded);
        const decodedHash = rawHash ? decodeFn(rawHash) : '';
        return decodedBase + (decodedHash ? '#' + decodedHash : '');
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function ensureFrameForTab(tabId) {
  const existing = framesByTab.get(tabId);
  if (existing) return existing;
  if (!controller || !stageEl) {
    throw new Error('HrzScram controller is not initialized.');
  }

  const iframe = document.createElement('iframe');
  iframe.id = 'vbp-frame-' + tabId.replace(/[^a-zA-Z0-9_-]/g, '');
  iframe.className = 'vbp-frame';
  iframe.dataset.active = tabId === activeTabId ? 'true' : 'false';
  stageEl.appendChild(iframe);

  const frame = controller.createFrame(iframe);
  wrapFrameFetchHandler(frame);
  const plugin = new globalThis.$scramjet.Plugin('horizon-vbp-' + frame.id);

  plugin.tap(frame.hooks.init.post, (ctx) => {
    if (!ctx) return;
    const win = ctx.window;
    const client = ctx.client;

    if (client && typeof client.rewriteUrl === 'function' && !client.__horizonWrappedRewriteUrl) {
      const origRewriteUrl = client.rewriteUrl.bind(client);
      client.__horizonWrappedRewriteUrl = true;
      client.rewriteUrl = function (url, options) {
        const rewritten = origRewriteUrl(url, options);
        return activeSessionCodec
          ? encryptScramjetSensitiveParamsInUrl(rewritten, activeSessionCodec.encode)
          : rewritten;
      };
    }

    if (!ctx.isTopLevel) return;

    const emitState = (pushHistory) => {
      let currentUrl = '';
      try {
        currentUrl = client.url?.href || '';
      } catch {
        currentUrl = '';
      }
      let title = '';
      try {
        title = win.document?.title || '';
      } catch {
        title = '';
      }
      postToParent({
        type: 'VBP_STATE',
        tabId,
        url: currentUrl,
        title: title || currentUrl,
        isLoading: false,
        pushHistory: Boolean(pushHistory),
        cookieCount: getCookieCount(),
      });
    };

    lastHistoryPushTabId = tabId;
    emitState(true);

    if (client.hooks && client.hooks.lifecycle && client.hooks.lifecycle.navigate) {
      plugin.tap(client.hooks.lifecycle.navigate, (_navCtx, props) => {
        const nextUrl =
          (props && typeof props.url === 'string' && props.url) ||
          (client.url?.href || '');
        let title = '';
        try {
          title = win.document?.title || '';
        } catch {
          title = '';
        }
        lastHistoryPushTabId = tabId;
        postToParent({
          type: 'VBP_STATE',
          tabId,
          url: nextUrl,
          title: title || nextUrl,
          isLoading: false,
          pushHistory: true,
          cookieCount: getCookieCount(),
        });
      });
    }

    try {
      const attachTitleObserver = () => {
        const doc = win.document;
        if (!doc || typeof MutationObserver === 'undefined') return;
        const targetNode = doc.querySelector('title') || doc.head;
        if (!targetNode) return;
        const obs = new MutationObserver(() => {
          let currentUrl = '';
          try {
            currentUrl = client.url?.href || '';
          } catch {
            currentUrl = '';
          }
          const nextTitle = doc.title || currentUrl;
          postToParent({
            type: 'VBP_STATE',
            tabId,
            url: currentUrl,
            title: nextTitle,
            isLoading: false,
            pushHistory: false,
            cookieCount: getCookieCount(),
          });
        });
        obs.observe(targetNode, { subtree: true, childList: true, characterData: true });
      };

      if (win.document?.readyState === 'loading') {
        win.document.addEventListener(
          'DOMContentLoaded',
          () => {
            attachTitleObserver();
            emitState(false);
          },
          { once: true }
        );
      } else {
        attachTitleObserver();
      }
      win.addEventListener('load', () => emitState(false), { once: true });
      win.addEventListener('popstate', () => emitState(true));
      win.addEventListener('hashchange', () => emitState(true));
      win.addEventListener('beforeunload', () => {
        postToParent({
          type: 'VBP_LOADING',
          tabId,
          isLoading: true,
        });
      });
    } catch {
      // ignore title observer failure
    }
  });

  iframe.addEventListener('load', () => {
    const decodedUrl = extractFallbackDecodedUrl(frame, iframe);
    let docTitle = '';
    try {
      docTitle = iframe.contentDocument?.title || '';
    } catch {
      docTitle = '';
    }
    if (decodedUrl || docTitle) {
      postToParent({
        type: 'VBP_STATE',
        tabId,
        url: decodedUrl,
        title: docTitle || decodedUrl,
        isLoading: false,
        pushHistory: false,
        cookieCount: getCookieCount(),
      });
    } else {
      postToParent({
        type: 'VBP_LOADING',
        tabId,
        isLoading: false,
      });
    }
  });

  const entry = { frame, iframe };
  framesByTab.set(tabId, entry);
  return entry;
}

function closeTabFrame(tabId) {
  const entry = framesByTab.get(tabId);
  if (!entry) return;
  framesByTab.delete(tabId);
  if (controller && Array.isArray(controller.frames)) {
    const idx = controller.frames.indexOf(entry.frame);
    if (idx !== -1) controller.frames.splice(idx, 1);
  }
  try {
    entry.iframe.src = 'about:blank';
    entry.iframe.remove();
  } catch {
    // ignore
  }
}

window.addEventListener('message', async (event) => {
  if (!EXPECTED_MAIN_ORIGIN) return;
  if (event.source !== window.parent || event.origin !== EXPECTED_MAIN_ORIGIN) {
    return;
  }
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

  try {
    if (msg.type === 'VBP_INIT') {
      await ensureInitialized(msg.wispUrl, msg.expiresAt);
      if (typeof msg.tabId === 'string' && typeof msg.url === 'string' && msg.url) {
        setActiveTabVisibility(msg.tabId);
        const { frame } = ensureFrameForTab(msg.tabId);
        lastHistoryPushTabId = msg.tabId;
        frame.go(msg.url);
      }
      return;
    }

    if (msg.type === 'VBP_REFRESH_TOKEN') {
      await ensureInitialized(msg.wispUrl, msg.expiresAt);
      return;
    }

    if (msg.type === 'VBP_NAVIGATE') {
      await ensureInitialized(msg.wispUrl, msg.expiresAt);
      if (typeof msg.tabId !== 'string' || typeof msg.url !== 'string' || !msg.url) return;
      setActiveTabVisibility(msg.tabId);
      const { frame } = ensureFrameForTab(msg.tabId);
      lastHistoryPushTabId = msg.tabId;
      frame.go(msg.url);
      return;
    }

    if (msg.type === 'VBP_SELECT_TAB') {
      if (typeof msg.tabId === 'string') {
        setActiveTabVisibility(msg.tabId);
      }
      return;
    }

    if (msg.type === 'VBP_CLOSE_TAB') {
      if (typeof msg.tabId === 'string') {
        closeTabFrame(msg.tabId);
      }
      return;
    }

    if (msg.type === 'VBP_BACK') {
      if (typeof msg.tabId !== 'string') return;
      const entry = framesByTab.get(msg.tabId);
      if (entry && lastHistoryPushTabId === msg.tabId) {
        entry.frame.back();
      } else if (entry && typeof msg.fallbackUrl === 'string' && msg.fallbackUrl) {
        lastHistoryPushTabId = msg.tabId;
        entry.frame.go(msg.fallbackUrl);
      }
      return;
    }

    if (msg.type === 'VBP_FORWARD') {
      if (typeof msg.tabId !== 'string') return;
      const entry = framesByTab.get(msg.tabId);
      if (entry && lastHistoryPushTabId === msg.tabId) {
        entry.frame.forward();
      } else if (entry && typeof msg.fallbackUrl === 'string' && msg.fallbackUrl) {
        lastHistoryPushTabId = msg.tabId;
        entry.frame.go(msg.fallbackUrl);
      }
      return;
    }

    if (msg.type === 'VBP_RELOAD') {
      if (typeof msg.tabId !== 'string') return;
      const entry = framesByTab.get(msg.tabId);
      if (entry) {
        entry.frame.reload();
      } else if (typeof msg.fallbackUrl === 'string' && msg.fallbackUrl && controller) {
        setActiveTabVisibility(msg.tabId);
        const created = ensureFrameForTab(msg.tabId);
        created.frame.go(msg.fallbackUrl);
      }
      return;
    }

    if (msg.type === 'VBP_CLEAR_COOKIES') {
      if (controller && controller.cookieJar) {
        controller.cookieJar.clear();
        if (typeof controller.persistCookies === 'function') {
          await controller.persistCookies();
        }
      }
      postToParent({
        type: 'VBP_COOKIES_CLEARED',
        cookieCount: 0,
      });
    }
  } catch (err) {
    postToParent({
      type: 'VBP_ERROR',
      tabId: typeof msg.tabId === 'string' ? msg.tabId : undefined,
      message: err instanceof Error ? err.message : 'HrzScram execution failed.',
    });
  }
});

postToParent({ type: 'VBP_HOST_BOOTED' });
`;

function applyScramjetSecurityHeaders(
  appConfig: AppConfig,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  const protoHeader = req.headers['x-forwarded-proto'];
  const forwardedProto =
    typeof protoHeader === 'string'
      ? protoHeader.split(',')[0].trim().toLowerCase()
      : '';
  const isHttps = req.secure || forwardedProto === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  } else if (appConfig.requireHttps && appConfig.isProduction) {
    res.status(403).type('text/plain').send('HTTPS is required');
    return;
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(), camera=(), microphone=(), payment=(), usb=()'
  );
  next();
}

export function createScramjetRuntimeRouter(
  appConfig: AppConfig = defaultConfig,
  tokenManager?: WispTokenManager
): express.Router {
  const router = express.Router();
  if (!appConfig.vbrowserPlusEnabled) {
    return router;
  }

  const withHeaders: express.RequestHandler = (req, res, next) =>
    applyScramjetSecurityHeaders(appConfig, req, res, next);

  router.get('/sw.js', withHeaders, (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-store');
    res.send(SW_JS);
  });

  const staticOptions = {
    fallthrough: false,
    maxAge: appConfig.isProduction ? '1h' : 0,
    setHeaders: (res: express.Response, filePath: string) => {
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      if (filePath.endsWith('.wasm')) {
        res.setHeader('Content-Type', 'application/wasm');
      } else if (filePath.endsWith('.mjs') || filePath.endsWith('.js')) {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      }
    },
  };

  router.use('/scramjet', withHeaders, express.static(scramjetPath, staticOptions));
  router.use('/controller', withHeaders, express.static(controllerPath, staticOptions));
  router.use('/libcurl', withHeaders, express.static(libcurlDistPath, staticOptions));

  router.get('/vbrowser-plus/host.css', withHeaders, (_req, res) => {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(HOST_CSS);
  });

  router.get('/vbrowser-plus/host.js', withHeaders, (_req, res) => {
    const { encodeSource, decodeSource } = buildSelfContainedCodecFunctionsSource(
      generateSessionCodecKeyHex()
    );
    const renderedHostJs = HOST_JS
      .replace('__VBP_CODEC_ENCODE__', () => encodeSource)
      .replace('__VBP_CODEC_DECODE__', () => decodeSource);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderedHostJs);
  });

  router.get('/vbrowser-plus/frame', withHeaders, (req, res) => {
    const encryptedCtx = typeof req.query.ctx === 'string' ? req.query.ctx.trim() : null;
    let requestedMainOrigin: string | null =
      typeof req.query.mainOrigin === 'string' ? req.query.mainOrigin : null;

    if (encryptedCtx) {
      if (!tokenManager) {
        logger.warn('scramjet_proxy.frame.missing_token_manager');
        res
          .status(403)
          .type('text/plain')
          .send('Unauthorized parent origin for HrzScram proxy frame.');
        return;
      }
      const verified = tokenManager.verifyFrameToken(encryptedCtx);
      if (!verified.valid || !verified.payload) {
        logger.warn('scramjet_proxy.frame.invalid_ctx', {
          reason: verified.reason || 'Invalid frame token',
        });
        res
          .status(403)
          .type('text/plain')
          .send('Unauthorized parent origin for HrzScram proxy frame.');
        return;
      }
      requestedMainOrigin = verified.payload.origin;
    }

    const allowedMainOrigin = resolveAllowedMainOriginForProxy(
      req,
      appConfig,
      requestedMainOrigin
    );

    if (!allowedMainOrigin) {
      logger.warn('scramjet_proxy.frame.denied_main_origin', {
        hasEncryptedCtx: Boolean(encryptedCtx),
      });
      res
        .status(403)
        .type('text/plain')
        .send('Unauthorized parent origin for HrzScram proxy frame.');
      return;
    }

    const wsMainOrigin = allowedMainOrigin.replace(/^http/i, 'ws');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self'",
        `connect-src 'self' data: blob: ${wsMainOrigin}`,
        "frame-src 'self'",
        "worker-src 'self' blob:",
        `frame-ancestors ${allowedMainOrigin}`,
        "base-uri 'self'",
      ].join('; ')
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>HrzScram Runtime</title>
    <link rel="stylesheet" href="/vbrowser-plus/host.css" />
  </head>
  <body>
    <div id="vbp-stage"></div>
    <script id="vbp-boot" type="application/json">${safeJson({ mainOrigin: allowedMainOrigin })}</script>
    <script src="/scramjet/scramjet.js"></script>
    <script src="/controller/controller.api.js"></script>
    <script type="module" src="/vbrowser-plus/host.js"></script>
  </body>
</html>
`);
  });

  return router;
}

export function createScramjetProxyApp(
  appConfig: AppConfig = defaultConfig,
  tokenManager?: WispTokenManager
): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => applyScramjetSecurityHeaders(appConfig, req, res, next));

  if (!appConfig.vbrowserPlusEnabled) {
    app.use((_req, res) => {
      res.status(403).type('text/plain').send('HrzScram is disabled');
    });
    return app;
  }

  app.use('/', createScramjetRuntimeRouter(appConfig, tokenManager));

  // Never expose main-app /api/* or legacy proxy routes on the separate Scramjet proxy origin
  app.use((req, res) => {
    const safePath = escapeHtml(req.path);
    if (req.path.startsWith('/api')) {
      res.status(404).json({ ok: false, error: 'Main API is not exposed on proxy origin.' });
      return;
    }
    res.status(404).type('text/plain').send(`Not found on proxy origin: ${safePath}`);
  });

  return app;
}
