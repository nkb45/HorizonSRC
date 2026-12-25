import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AddressToolbar } from './components/AddressToolbar';
import { ProxyViewport } from './components/ProxyViewport';
import { SideDrawer } from './components/SideDrawer';
import { TabStrip } from './components/TabStrip';
import { CRYPTO_BRIDGE_NAME, STATE_BRIDGE_NAME } from './core/bridgeTransport';
import { useHorizonBrowser } from './core/browserEngine';
import {
  clearBrowserSessionCookies,
  createBrowserProxySession,
  getBrowserSessionInfo,
  requestEncryptedBrowserUrl,
} from './core/browserProxyClient';
import {
  clearHeadlessCookies,
  closeHeadlessTab,
  createHeadlessSession,
  createHeadlessTab,
  destroyHeadlessSession,
  destroyHeadlessSessionBeacon,
  getHeadlessEngineLabel,
  getHeadlessStatus,
  type HeadlessEngineId,
  type HeadlessRenderMode,
  type HeadlessStatusSnapshot,
  type HeadlessTabSnapshot,
  isScreenshotSupported,
  loadSavedHeadlessEngine,
  loadSavedHeadlessRenderMode,
  navigateHeadlessTab,
  performHeadlessAction,
  saveHeadlessEngine,
  saveHeadlessRenderMode,
  setHeadlessBlockMedia,
  stopHeadlessEngine,
} from './core/headlessClient';
import type { VBrowserPlusHandle } from './components/VBrowserPlusViewport';
import {
  clearAllHistory,
  deleteBookmarkById,
  deleteHistoryById,
  listBookmarks,
  listHistory,
  normalizeLibraryUrl,
  recordHistoryEntry,
  toggleBookmark,
  updateLatestHistoryTitle,
} from './core/libraryDb';
import type { BookmarkItem, HistoryItem, ProxyMode } from './core/types';
import {
  isSearchUrl,
  normalizeAndValidateClientUrl,
  parseSearchUrl,
  resolveInputToUrlOrSearch,
} from './core/urlUtils';
import {
  createVBrowserPlusSession,
  getVBrowserPlusConfig,
  type VBrowserPlusConfig,
  type VBrowserPlusSession,
} from './core/vbrowserPlusClient';
import {
  createCustomWallpaperFromFile,
  HOME_WALLPAPERS,
  type HomeWallpaper,
  loadCustomWallpapers,
  loadSavedWallpaperId,
  removeCustomWallpaper,
  saveWallpaperId,
} from './core/wallpapers';

export default function App() {
  const browser = useHorizonBrowser();
  const [mode, setMode] = useState<ProxyMode>('browser');
  const [customWallpapers, setCustomWallpapers] = useState<HomeWallpaper[]>(() =>
    loadCustomWallpapers()
  );
  const [wallpaperId, setWallpaperId] = useState<string>(() => loadSavedWallpaperId());
  const [prevWallpaperId, setPrevWallpaperId] = useState<string | null>(null);
  const [isRotatingKey, setIsRotatingKey] = useState(false);
  const fadeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (fadeTimerRef.current !== null) {
        window.clearTimeout(fadeTimerRef.current);
      }
    };
  }, []);

  const [vSessionId, setVSessionId] = useState<string | null>(null);
  const [vCookieCount, setVCookieCount] = useState<number>(0);
  const [vInitializing, setVInitializing] = useState<boolean>(true);
  const [vError, setVError] = useState<string | null>(null);

  const vSessionIdRef = useRef<string | null>(null);
  vSessionIdRef.current = vSessionId;

  const initVBrowserSession = useCallback(async () => {
    setVInitializing(true);
    setVError(null);
    try {
      const created = await createBrowserProxySession();
      setVSessionId(created.sessionId);
      setVCookieCount(created.cookieCount);
      return created.sessionId;
    } catch (err) {
      setVError(err instanceof Error ? err.message : 'HrzEngine session initialization failed.');
      return null;
    } finally {
      setVInitializing(false);
    }
  }, []);

  useEffect(() => {
    void initVBrowserSession();
  }, [initVBrowserSession]);

  const refreshVCookies = useCallback(async (sid: string) => {
    const info = await getBrowserSessionInfo(sid);
    if (info) setVCookieCount(info.cookieCount);
  }, []);

  // VBrowser+ (Scramjet separate-origin + Wisp) state
  const [vpConfig, setVpConfig] = useState<VBrowserPlusConfig | null>(null);
  const [vpSession, setVpSession] = useState<VBrowserPlusSession | null>(null);
  const [vpInitializing, setVpInitializing] = useState<boolean>(false);
  const [vpError, setVpError] = useState<string | null>(null);
  const [vpCookieCount, setVpCookieCount] = useState<number>(0);
  const [vpActivated, setVpActivated] = useState<boolean>(false);

  const vpSessionRef = useRef<VBrowserPlusSession | null>(null);
  vpSessionRef.current = vpSession;
  const vpLastErrorRef = useRef<string | null>(null);
  const vbpCommandRef = useRef<VBrowserPlusHandle | null>(null);
  const pendingVpNavsRef = useRef<Array<{ tabId: string; url: string }>>([]);

  const refreshVBrowserPlusConfig = useCallback(() => {
    void getVBrowserPlusConfig().then((cfg) => {
      if (cfg) {
        setVpConfig(cfg);
        if (!cfg.available && cfg.unavailableReason) {
          vpLastErrorRef.current = cfg.unavailableReason;
        }
      }
    });
  }, []);

  useEffect(() => {
    refreshVBrowserPlusConfig();
  }, [refreshVBrowserPlusConfig]);

  const ensureVBrowserPlusSession = useCallback(
    async (forceRefresh: boolean = false): Promise<VBrowserPlusSession | null> => {
      const existing = vpSessionRef.current;
      if (!forceRefresh && existing && existing.expiresAt - Date.now() > 25_000) {
        return existing;
      }
      setVpInitializing(true);
      setVpError(null);
      vpLastErrorRef.current = null;
      try {
        const nextSession = await createVBrowserPlusSession();
        vpSessionRef.current = nextSession;
        setVpSession(nextSession);
        setVpConfig((prev) =>
          prev
            ? { ...prev, available: true, proxyOrigin: nextSession.proxyOrigin, unavailableReason: null }
            : prev
        );
        return nextSession;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'HrzScram session unavailable.';
        vpLastErrorRef.current = msg;
        setVpError(msg);
        return null;
      } finally {
        setVpInitializing(false);
      }
    },
    []
  );

  const flushPendingVbpNavs = useCallback(() => {
    const handle = vbpCommandRef.current;
    if (!handle || pendingVpNavsRef.current.length === 0) return;
    const queued = pendingVpNavsRef.current.splice(0, pendingVpNavsRef.current.length);
    for (const item of queued) {
      handle.navigate(item.tabId, item.url);
    }
  }, []);

  // Independent Headless sessions per engine (Chromium & Obscura can run concurrently)
  const [hSessions, setHSessions] = useState<Partial<Record<HeadlessEngineId, string>>>({});
  const [hEngine, setHEngine] = useState<HeadlessEngineId>(() => loadSavedHeadlessEngine());
  const [hRenderMode, setHRenderMode] = useState<HeadlessRenderMode>(() => loadSavedHeadlessRenderMode());
  const [hCookieCount, setHCookieCount] = useState<number>(0);
  const [hBlockMedia, setHBlockMedia] = useState<boolean>(true);
  const [hStatus, setHStatus] = useState<HeadlessStatusSnapshot | null>(null);
  const [hInitializing, setHInitializing] = useState<boolean>(false);
  const [hError, setHError] = useState<string | null>(null);
  const [headlessTabMap, setHeadlessTabMap] = useState<Record<string, string>>({});
  const [headlessTabSessions, setHeadlessTabSessions] = useState<Record<string, string>>({});
  const [headlessTabEngines, setHeadlessTabEngines] = useState<Record<string, HeadlessEngineId>>({});
  const [headlessNavHistory, setHeadlessNavHistory] = useState<
    Record<string, { canGoBack: boolean; canGoForward: boolean }>
  >({});

  const hSessionsRef = useRef<Partial<Record<HeadlessEngineId, string>>>({});
  hSessionsRef.current = hSessions;
  const hEngineRef = useRef<HeadlessEngineId>(hEngine);
  hEngineRef.current = hEngine;
  const headlessTabMapRef = useRef<Record<string, string>>({});
  headlessTabMapRef.current = headlessTabMap;
  const headlessTabSessionsRef = useRef<Record<string, string>>({});
  headlessTabSessionsRef.current = headlessTabSessions;
  const headlessTabEnginesRef = useRef<Record<string, HeadlessEngineId>>({});
  headlessTabEnginesRef.current = headlessTabEngines;
  const hDestroyPromisesRef = useRef<Partial<Record<HeadlessEngineId, Promise<void>>>>({});
  const hSessionGenRef = useRef<Record<HeadlessEngineId, number>>({
    chromium: 0,
    obscura: 0,
    lightpanda: 0,
  });
  const hLastErrorRef = useRef<string | null>(null);
  const hStatusRef = useRef<HeadlessStatusSnapshot | null>(null);
  hStatusRef.current = hStatus;
  const hSessionId = hSessions[hEngine] ?? null;

  const refreshHeadlessStatus = useCallback(() => {
    void getHeadlessStatus().then((st) => {
      if (st) setHStatus(st);
    });
  }, []);

  useEffect(() => {
    void getHeadlessStatus().then((status) => {
      if (status) {
        setHStatus(status);
        setHBlockMedia(status.blockHeavyMediaDefault);
        if (!isScreenshotSupported(status, hEngineRef.current)) {
          setHRenderMode('dom');
          saveHeadlessRenderMode('dom');
        }
        // Never auto-select or auto-switch the user's chosen engine.
        // If the saved engine is unavailable, keep it selected and surface the reason in UI.
        const selected = status.engines.find((e) => e.id === hEngineRef.current);
        if (selected && !selected.available && selected.unavailableReason) {
          setHError(selected.unavailableReason);
        }
      }
    });
  }, []);

  useEffect(() => {
    const onPageExit = () => {
      for (const sid of Object.values(hSessionsRef.current)) {
        if (sid) destroyHeadlessSessionBeacon(sid);
      }
    };
    window.addEventListener('beforeunload', onPageExit);
    window.addEventListener('pagehide', onPageExit);
    return () => {
      window.removeEventListener('beforeunload', onPageExit);
      window.removeEventListener('pagehide', onPageExit);
    };
  }, []);

  const destroySessionTracked = useCallback(
    async (engine: HeadlessEngineId, sid: string) => {
      const task = (async () => {
        const prev = hDestroyPromisesRef.current[engine];
        if (prev) {
          await prev.catch(() => {});
        }
        await destroyHeadlessSession(sid);
      })();
      hDestroyPromisesRef.current[engine] = task;
      try {
        await task;
      } finally {
        if (hDestroyPromisesRef.current[engine] === task) {
          delete hDestroyPromisesRef.current[engine];
        }
      }
    },
    []
  );

  const clearEngineSessionState = useCallback((engine: HeadlessEngineId) => {
    const nextSessions = { ...hSessionsRef.current };
    delete nextSessions[engine];
    hSessionsRef.current = nextSessions;
    setHSessions(nextSessions);
    if (hEngineRef.current === engine) {
      setHCookieCount(0);
    }
  }, []);

  const closeOrReleaseHeadlessTab = useCallback(
    (tabId: string) => {
      const htabId = headlessTabMapRef.current[tabId];
      const hsid = headlessTabSessionsRef.current[tabId];
      const engine = headlessTabEnginesRef.current[tabId];
      if (!htabId) return;

      const nextMap = { ...headlessTabMapRef.current };
      delete nextMap[tabId];
      headlessTabMapRef.current = nextMap;
      setHeadlessTabMap(nextMap);

      const nextTabSessions = { ...headlessTabSessionsRef.current };
      delete nextTabSessions[tabId];
      headlessTabSessionsRef.current = nextTabSessions;
      setHeadlessTabSessions(nextTabSessions);

      const nextTabEngines = { ...headlessTabEnginesRef.current };
      delete nextTabEngines[tabId];
      headlessTabEnginesRef.current = nextTabEngines;
      setHeadlessTabEngines(nextTabEngines);

      setHeadlessNavHistory((prev) => {
        const next = { ...prev };
        delete next[tabId];
        return next;
      });

      if (!hsid || !engine) return;

      const remainingForEngine = Object.values(nextTabEngines).filter((e) => e === engine).length;
      if (remainingForEngine === 0) {
        // Last tab for this engine closed — tear down its session & browser immediately without disturbing the other engine
        hSessionGenRef.current[engine] += 1;
        if (hSessionsRef.current[engine] === hsid) {
          clearEngineSessionState(engine);
        }
        void destroySessionTracked(engine, hsid).finally(() => {
          refreshHeadlessStatus();
        });
      } else {
        void closeHeadlessTab(hsid, htabId).then((res) => {
          if (res.sessionDestroyed && hSessionsRef.current[engine] === hsid) {
            clearEngineSessionState(engine);
          }
          refreshHeadlessStatus();
        });
      }
    },
    [clearEngineSessionState, destroySessionTracked, refreshHeadlessStatus]
  );

  const ensureHeadlessSession = useCallback(
    async (requestedEngine?: HeadlessEngineId) => {
      const targetEngine = requestedEngine ?? hEngineRef.current;
      const existing = hSessionsRef.current[targetEngine];
      if (existing) {
        return existing;
      }
      const myGen = ++hSessionGenRef.current[targetEngine];
      setHInitializing(true);
      setHError(null);
      hLastErrorRef.current = null;
      try {
        const pendingDestroy = hDestroyPromisesRef.current[targetEngine];
        if (pendingDestroy) {
          await pendingDestroy.catch(() => {});
        }
        if (myGen !== hSessionGenRef.current[targetEngine]) {
          return null;
        }
        const created = await createHeadlessSession({
          engine: targetEngine,
          replaceActive: true,
        });
        if (myGen !== hSessionGenRef.current[targetEngine]) {
          void destroySessionTracked(targetEngine, created.sessionId).finally(() => {
            refreshHeadlessStatus();
          });
          return null;
        }

        // Enforce strictly 1 active engine in UI state matching server replaceActive
        const nextTabEngines = { ...headlessTabEnginesRef.current };
        const nextTabMap = { ...headlessTabMapRef.current };
        const nextTabSessions = { ...headlessTabSessionsRef.current };
        const staleTabs: string[] = [];
        for (const [tid, eng] of Object.entries(nextTabEngines)) {
          if (eng !== created.engine) {
            delete nextTabEngines[tid];
            delete nextTabMap[tid];
            delete nextTabSessions[tid];
            staleTabs.push(tid);
          }
        }
        if (staleTabs.length > 0) {
          headlessTabEnginesRef.current = nextTabEngines;
          setHeadlessTabEngines(nextTabEngines);
          headlessTabMapRef.current = nextTabMap;
          setHeadlessTabMap(nextTabMap);
          headlessTabSessionsRef.current = nextTabSessions;
          setHeadlessTabSessions(nextTabSessions);
          setHeadlessNavHistory((prev) => {
            const next = { ...prev };
            for (const tid of staleTabs) delete next[tid];
            return next;
          });
          for (const tid of staleTabs) {
            browser.resetTabHome(tid);
          }
        }

        const nextSessions: Partial<Record<HeadlessEngineId, string>> = {
          [created.engine]: created.sessionId,
        };
        hSessionsRef.current = nextSessions;
        setHSessions(nextSessions);
        if (hEngineRef.current === created.engine) {
          setHCookieCount(created.cookieCount);
          setHBlockMedia(created.blockHeavyMedia);
        }
        refreshHeadlessStatus();
        return created.sessionId;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Headless browser unavailable.';
        hLastErrorRef.current = message;
        if (myGen === hSessionGenRef.current[targetEngine]) {
          setHError(message);
        }
        refreshHeadlessStatus();
        return null;
      } finally {
        if (myGen === hSessionGenRef.current[targetEngine]) {
          setHInitializing(false);
        }
      }
    },
    [browser, destroySessionTracked, refreshHeadlessStatus]
  );

  const ensureHeadlessTabFor = useCallback(
    async (sid: string, engine: HeadlessEngineId, unifiedTabId: string): Promise<string> => {
      const existing = headlessTabMapRef.current[unifiedTabId];
      const existingSid = headlessTabSessionsRef.current[unifiedTabId];
      if (existing && existingSid === sid) return existing;
      const created = await createHeadlessTab(sid, `hl-${unifiedTabId.replace(/[^a-zA-Z0-9_-]/g, '')}`);
      const nextMap = { ...headlessTabMapRef.current, [unifiedTabId]: created.tabId };
      headlessTabMapRef.current = nextMap;
      setHeadlessTabMap(nextMap);

      const nextTabSessions = { ...headlessTabSessionsRef.current, [unifiedTabId]: sid };
      headlessTabSessionsRef.current = nextTabSessions;
      setHeadlessTabSessions(nextTabSessions);

      const nextTabEngines = { ...headlessTabEnginesRef.current, [unifiedTabId]: engine };
      headlessTabEnginesRef.current = nextTabEngines;
      setHeadlessTabEngines(nextTabEngines);
      return created.tabId;
    },
    []
  );

  const [searchReloadKeys, setSearchReloadKeys] = useState<Record<string, number>>({});

  const navigateUnified = useCallback(
    async (
      tabId: string,
      rawUrl: string,
      options: {
        targetMode?: ProxyMode;
        pushHistory?: boolean;
        nextHistoryIndex?: number;
        cacheBuster?: number;
        targetEngine?: HeadlessEngineId;
      } = {}
    ) => {
      const activeMode = options.targetMode ?? mode;

      if (isSearchUrl(rawUrl)) {
        const parsed = parseSearchUrl(rawUrl);
        if (!parsed) {
          browser.applyExternalTabError(tabId, '検索キーワードを入力してください。');
          return;
        }
        if (headlessTabMapRef.current[tabId]) {
          closeOrReleaseHeadlessTab(tabId);
        }
        browser.applyExternalNavigation(tabId, rawUrl, 'search', activeMode, {
          pushHistory: options.pushHistory ?? true,
          nextHistoryIndex: options.nextHistoryIndex,
          title: parsed.query,
          urlInput: parsed.query,
        });
        if (options.cacheBuster) {
          setSearchReloadKeys((prev) => ({
            ...prev,
            [tabId]: (prev[tabId] ?? 0) + 1,
          }));
        }
        return;
      }

      if (activeMode === 'html') {
        await browser.navigateTab(tabId, rawUrl, {
          pushHistory: options.pushHistory,
          nextHistoryIndex: options.nextHistoryIndex,
          cacheBuster: options.cacheBuster,
        });
        return;
      }

      const validation = normalizeAndValidateClientUrl(rawUrl);
      if (!validation.ok) {
        browser.applyExternalTabError(tabId, validation.reason);
        return;
      }

      if (activeMode === 'headless') {
        const targetEngine = options.targetEngine ?? headlessTabEnginesRef.current[tabId] ?? hEngineRef.current;
        const attemptHeadlessNav = async (allowRetry: boolean): Promise<void> => {
          const hsid = await ensureHeadlessSession(targetEngine);
          if (!hsid) {
            browser.applyExternalTabError(
              tabId,
              hLastErrorRef.current || 'Headless session unavailable.'
            );
            return;
          }
          try {
            setHError(null);
            const htabId = await ensureHeadlessTabFor(hsid, targetEngine, tabId);
            browser.applyExternalNavigation(
              tabId,
              validation.normalizedUrl,
              `headless:${targetEngine}:${htabId}`,
              'headless',
              {
                pushHistory: options.pushHistory,
                nextHistoryIndex: options.nextHistoryIndex,
              }
            );
            const snap = await navigateHeadlessTab(hsid, htabId, validation.normalizedUrl);
            setHeadlessNavHistory((prev) => ({
              ...prev,
              [tabId]: { canGoBack: snap.canGoBack, canGoForward: snap.canGoForward },
            }));
            browser.applyExternalTabState(tabId, {
              title: snap.title || snap.url,
              displayUrl: snap.url || validation.normalizedUrl,
              isLoading: snap.isLoading,
              error: snap.error,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Headless navigation failed.';
            const isExpiredSession = /session expired|invalid/i.test(msg);
            if (allowRetry && isExpiredSession) {
              clearEngineSessionState(targetEngine);
              const nextMap = { ...headlessTabMapRef.current };
              delete nextMap[tabId];
              headlessTabMapRef.current = nextMap;
              setHeadlessTabMap(nextMap);
              const nextTabSessions = { ...headlessTabSessionsRef.current };
              delete nextTabSessions[tabId];
              headlessTabSessionsRef.current = nextTabSessions;
              setHeadlessTabSessions(nextTabSessions);
              await attemptHeadlessNav(false);
              return;
            }
            browser.applyExternalTabError(tabId, msg);
          }
        };
        await attemptHeadlessNav(true);
        return;
      }

      if (activeMode === 'browser_plus') {
        setVpError(null);
        browser.applyExternalTabState(tabId, { isLoading: true, error: null });
        const sessionInfo = await ensureVBrowserPlusSession(false);
        if (!sessionInfo) {
          browser.applyExternalTabError(
            tabId,
            vpLastErrorRef.current || 'HrzScram session unavailable.'
          );
          return;
        }
        setVpActivated(true);
        browser.applyExternalNavigation(
          tabId,
          validation.normalizedUrl,
          `vbrowser-plus:${tabId}`,
          'browser_plus',
          {
            pushHistory: options.pushHistory,
            nextHistoryIndex: options.nextHistoryIndex,
          }
        );
        if (vbpCommandRef.current) {
          vbpCommandRef.current.navigate(tabId, validation.normalizedUrl);
        } else {
          pendingVpNavsRef.current.push({ tabId, url: validation.normalizedUrl });
        }
        return;
      }

      let sid = vSessionIdRef.current;
      if (!sid) {
        sid = await initVBrowserSession();
        if (!sid) {
          browser.applyExternalTabError(tabId, 'HrzEngine session unavailable.');
          return;
        }
      }

      try {
        setVError(null);
        browser.applyExternalTabState(tabId, { isLoading: true, error: null });
        const prepared = await requestEncryptedBrowserUrl(sid, validation.normalizedUrl, tabId);
        const src = options.cacheBuster
          ? `${prepared.proxySrc}&r=${options.cacheBuster}`
          : prepared.proxySrc;

        browser.applyExternalNavigation(tabId, prepared.normalizedUrl, src, 'browser', {
          pushHistory: options.pushHistory,
          nextHistoryIndex: options.nextHistoryIndex,
        });
      } catch (err) {
        browser.applyExternalTabError(
          tabId,
          err instanceof Error ? err.message : 'Navigation failed.'
        );
      }
    },
    [
      browser,
      clearEngineSessionState,
      closeOrReleaseHeadlessTab,
      ensureHeadlessSession,
      ensureHeadlessTabFor,
      ensureVBrowserPlusSession,
      initVBrowserSession,
      mode,
    ]
  );

  const navigateUnifiedRef = useRef(navigateUnified);
  navigateUnifiedRef.current = navigateUnified;

  const isSourceForTabRef = useRef(browser.isSourceForTab);
  isSourceForTabRef.current = browser.isSourceForTab;
  const applyPageLoadedRef = useRef(browser.applyExternalPageLoaded);
  applyPageLoadedRef.current = browser.applyExternalPageLoaded;
  const applyUrlUpdateRef = useRef(browser.applyExternalUrlUpdate);
  applyUrlUpdateRef.current = browser.applyExternalUrlUpdate;
  const applyTabErrorRef = useRef(browser.applyExternalTabError);
  applyTabErrorRef.current = browser.applyExternalTabError;
  const applyTabStateRef = useRef(browser.applyExternalTabState);
  applyTabStateRef.current = browser.applyExternalTabState;

  // Listen for VBroser iframe postMessages scoped to each unified tabId
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
      if (typeof data.tabId !== 'string') return;
      if (!data.type.startsWith('HORIZON_BROWSER_')) return;
      if (!isSourceForTabRef.current(data.tabId, event.source)) return;

      if (data.type === 'HORIZON_BROWSER_NAV_START') {
        applyTabStateRef.current(data.tabId, { isLoading: true, error: null });
        return;
      }

      if (data.type === 'HORIZON_BROWSER_PAGE_LOADED') {
        const displayUrl = typeof data.displayUrl === 'string' ? data.displayUrl : '';
        const title = typeof data.title === 'string' ? data.title : displayUrl;
        applyPageLoadedRef.current(data.tabId, title, displayUrl);
        if (vSessionIdRef.current) {
          void refreshVCookies(vSessionIdRef.current);
        }
        return;
      }

      if (data.type === 'HORIZON_BROWSER_URL_UPDATE') {
        if (typeof data.displayUrl === 'string' && data.displayUrl) {
          applyUrlUpdateRef.current(data.tabId, data.displayUrl);
        }
        return;
      }

      if (
        (data.type === 'HORIZON_BROWSER_NAV_REQUEST' || data.type === 'HORIZON_BROWSER_OPEN') &&
        typeof data.url === 'string'
      ) {
        applyTabStateRef.current(data.tabId, { isLoading: true, error: null });
        void navigateUnifiedRef.current(data.tabId, data.url, {
          targetMode: 'browser',
          pushHistory: true,
        });
        return;
      }

      if (data.type === 'HORIZON_BROWSER_ERROR') {
        applyTabErrorRef.current(
          data.tabId,
          typeof data.message === 'string' ? data.message : 'Request failed.'
        );
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [refreshVCookies]);

  const activeTab = browser.activeTab;

  // Keep global selector synced when switching across tabs that were loaded in different modes/engines
  const handleSelectTab = useCallback(
    (tabId: string) => {
      browser.selectTab(tabId);
      const target = browser.tabs.find((t) => t.id === tabId);
      if (target?.proxyMode && target.proxySrc !== 'search') {
        setMode(target.proxyMode);
        if (target.proxyMode === 'browser_plus') {
          vbpCommandRef.current?.selectTab(tabId);
        }
      }
      const tabEngine = headlessTabEnginesRef.current[tabId];
      if (tabEngine) {
        hEngineRef.current = tabEngine;
        setHEngine(tabEngine);
        if (!isScreenshotSupported(hStatusRef.current, tabEngine)) {
          setHRenderMode('dom');
          saveHeadlessRenderMode('dom');
        }
      }
    },
    [browser]
  );

  // Switch proxy mode — and immediately reload the currently open site in the new mode
  const handleModeChange = useCallback(
    (nextMode: ProxyMode) => {
      setMode(nextMode);
      if (nextMode === 'html' && browser.session.status === 'error') {
        browser.triggerKeyExchange();
      } else if (nextMode === 'browser_plus') {
        refreshVBrowserPlusConfig();
        if (vpConfig && !vpConfig.available && vpConfig.unavailableReason) {
          setVpError(vpConfig.unavailableReason);
        } else {
          setVpError(null);
        }
      } else if (nextMode === 'headless') {
        refreshHeadlessStatus();
      } else if (activeTab.proxyMode === 'headless' || headlessTabMapRef.current[activeTab.id]) {
        // Release the active tab's headless page (and its engine if it was the last tab for that engine)
        closeOrReleaseHeadlessTab(activeTab.id);
      }
      if (
        activeTab.currentUrl &&
        activeTab.proxySrc !== 'search' &&
        !isSearchUrl(activeTab.currentUrl) &&
        activeTab.proxyMode !== nextMode
      ) {
        void navigateUnified(activeTab.id, activeTab.currentUrl, {
          targetMode: nextMode,
          pushHistory: false,
          cacheBuster: Date.now(),
        });
      }
    },
    [
      activeTab.currentUrl,
      activeTab.id,
      activeTab.proxyMode,
      activeTab.proxySrc,
      browser,
      closeOrReleaseHeadlessTab,
      navigateUnified,
      refreshHeadlessStatus,
      refreshVBrowserPlusConfig,
      vpConfig,
    ]
  );

  const runHeadlessHistoryAction = useCallback(
    async (tabId: string, action: 'back' | 'forward' | 'reload') => {
      const hsid = headlessTabSessionsRef.current[tabId] ?? hSessionsRef.current[hEngineRef.current];
      const htabId = headlessTabMapRef.current[tabId];
      if (!hsid || !htabId) return;
      browser.applyExternalTabState(tabId, { isLoading: true, error: null });
      try {
        const snap = await performHeadlessAction(hsid, htabId, action);
        setHeadlessNavHistory((prev) => ({
          ...prev,
          [tabId]: { canGoBack: snap.canGoBack, canGoForward: snap.canGoForward },
        }));
        browser.applyExternalTabState(tabId, {
          title: snap.title || snap.url,
          displayUrl: snap.url,
          isLoading: snap.isLoading,
          error: snap.error,
          pushHistory: action !== 'reload',
        });
      } catch (err) {
        browser.applyExternalTabError(
          tabId,
          err instanceof Error ? err.message : 'Action failed.'
        );
      }
    },
    [browser]
  );

  const handleGoBack = useCallback(() => {
    if (activeTab.proxySrc === 'search') {
      if (activeTab.historyIndex <= 0) return;
      const nextIdx = activeTab.historyIndex - 1;
      const targetUrl = activeTab.historyStack[nextIdx];
      void navigateUnified(activeTab.id, targetUrl, {
        targetMode: mode,
        pushHistory: false,
        nextHistoryIndex: nextIdx,
      });
      return;
    }
    if (activeTab.proxyMode === 'headless') {
      void runHeadlessHistoryAction(activeTab.id, 'back');
      return;
    }
    if (activeTab.proxyMode === 'browser_plus') {
      if (activeTab.historyIndex <= 0) return;
      const nextIdx = activeTab.historyIndex - 1;
      const fallbackUrl = activeTab.historyStack[nextIdx];
      if (isSearchUrl(fallbackUrl)) {
        void navigateUnified(activeTab.id, fallbackUrl, {
          targetMode: mode,
          pushHistory: false,
          nextHistoryIndex: nextIdx,
        });
        return;
      }
      browser.applyExternalTabState(activeTab.id, { isLoading: true, error: null });
      vbpCommandRef.current?.back(activeTab.id, fallbackUrl);
      return;
    }
    if (activeTab.historyIndex <= 0) return;
    const nextIdx = activeTab.historyIndex - 1;
    const targetUrl = activeTab.historyStack[nextIdx];
    const targetMode = activeTab.proxyMode ?? mode;
    void navigateUnified(activeTab.id, targetUrl, {
      targetMode,
      pushHistory: false,
      nextHistoryIndex: nextIdx,
    });
  }, [activeTab, browser, mode, navigateUnified, runHeadlessHistoryAction]);

  const handleGoForward = useCallback(() => {
    if (activeTab.proxySrc === 'search') {
      if (
        activeTab.historyIndex < 0 ||
        activeTab.historyIndex >= activeTab.historyStack.length - 1
      ) {
        return;
      }
      const nextIdx = activeTab.historyIndex + 1;
      const targetUrl = activeTab.historyStack[nextIdx];
      void navigateUnified(activeTab.id, targetUrl, {
        targetMode: mode,
        pushHistory: false,
        nextHistoryIndex: nextIdx,
      });
      return;
    }
    if (activeTab.proxyMode === 'headless') {
      void runHeadlessHistoryAction(activeTab.id, 'forward');
      return;
    }
    if (activeTab.proxyMode === 'browser_plus') {
      if (
        activeTab.historyIndex < 0 ||
        activeTab.historyIndex >= activeTab.historyStack.length - 1
      ) {
        return;
      }
      const nextIdx = activeTab.historyIndex + 1;
      const fallbackUrl = activeTab.historyStack[nextIdx];
      if (isSearchUrl(fallbackUrl)) {
        void navigateUnified(activeTab.id, fallbackUrl, {
          targetMode: mode,
          pushHistory: false,
          nextHistoryIndex: nextIdx,
        });
        return;
      }
      browser.applyExternalTabState(activeTab.id, { isLoading: true, error: null });
      vbpCommandRef.current?.forward(activeTab.id, fallbackUrl);
      return;
    }
    if (
      activeTab.historyIndex < 0 ||
      activeTab.historyIndex >= activeTab.historyStack.length - 1
    ) {
      return;
    }
    const nextIdx = activeTab.historyIndex + 1;
    const targetUrl = activeTab.historyStack[nextIdx];
    const targetMode = activeTab.proxyMode ?? mode;
    void navigateUnified(activeTab.id, targetUrl, {
      targetMode,
      pushHistory: false,
      nextHistoryIndex: nextIdx,
    });
  }, [activeTab, browser, mode, navigateUnified, runHeadlessHistoryAction]);

  const handleReload = useCallback(() => {
    if (!activeTab.currentUrl) return;
    if (activeTab.proxySrc === 'search' || isSearchUrl(activeTab.currentUrl)) {
      setSearchReloadKeys((prev) => ({
        ...prev,
        [activeTab.id]: (prev[activeTab.id] ?? 0) + 1,
      }));
      return;
    }
    if (activeTab.proxyMode === 'headless') {
      void runHeadlessHistoryAction(activeTab.id, 'reload');
      return;
    }
    if (activeTab.proxyMode === 'browser_plus') {
      browser.applyExternalTabState(activeTab.id, { isLoading: true, error: null });
      vbpCommandRef.current?.reload(activeTab.id, activeTab.currentUrl);
      return;
    }
    const targetMode = activeTab.proxyMode ?? mode;
    void navigateUnified(activeTab.id, activeTab.currentUrl, {
      targetMode,
      pushHistory: false,
      cacheBuster: Date.now(),
    });
  }, [activeTab, browser, mode, navigateUnified, runHeadlessHistoryAction]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      closeOrReleaseHeadlessTab(tabId);
      vbpCommandRef.current?.closeTab(tabId);
      browser.closeTab(tabId);
    },
    [browser, closeOrReleaseHeadlessTab]
  );

  const handleGoHome = useCallback(() => {
    closeOrReleaseHeadlessTab(activeTab.id);
    vbpCommandRef.current?.closeTab(activeTab.id);
    browser.resetTabHome(activeTab.id);
  }, [activeTab.id, browser, closeOrReleaseHeadlessTab]);

  const handleClearCookies = useCallback(async () => {
    if (mode === 'headless') {
      if (!hSessionId) return;
      const ok = await clearHeadlessCookies(hSessionId);
      if (ok) setHCookieCount(0);
      return;
    }
    if (mode === 'browser_plus') {
      vbpCommandRef.current?.clearCookies();
      setVpCookieCount(0);
      return;
    }
    if (!vSessionId) return;
    const ok = await clearBrowserSessionCookies(vSessionId);
    if (ok) setVCookieCount(0);
  }, [hSessionId, mode, vSessionId]);

  const handleStopHeadlessEngine = useCallback(
    async (targetEngine?: HeadlessEngineId) => {
      const enginesToStop: HeadlessEngineId[] = targetEngine
        ? [targetEngine]
        : ['chromium', 'obscura', 'lightpanda'];
      const stopSet = new Set(enginesToStop);

      const nextMap = { ...headlessTabMapRef.current };
      const nextTabSessions = { ...headlessTabSessionsRef.current };
      const nextTabEngines = { ...headlessTabEnginesRef.current };
      const tabsToReset: string[] = [];

      for (const tabId of Object.keys(nextTabEngines)) {
        if (stopSet.has(nextTabEngines[tabId])) {
          delete nextMap[tabId];
          delete nextTabSessions[tabId];
          delete nextTabEngines[tabId];
          tabsToReset.push(tabId);
        }
      }

      headlessTabMapRef.current = nextMap;
      setHeadlessTabMap(nextMap);
      headlessTabSessionsRef.current = nextTabSessions;
      setHeadlessTabSessions(nextTabSessions);
      headlessTabEnginesRef.current = nextTabEngines;
      setHeadlessTabEngines(nextTabEngines);
      if (tabsToReset.length > 0) {
        setHeadlessNavHistory((prev) => {
          const next = { ...prev };
          for (const id of tabsToReset) delete next[id];
          return next;
        });
      }

      for (const eng of enginesToStop) {
        hSessionGenRef.current[eng] += 1;
        clearEngineSessionState(eng);
      }

      for (const tabId of tabsToReset) {
        browser.resetTabHome(tabId);
      }

      setHError(null);
      setHInitializing(true);
      try {
        const status = await stopHeadlessEngine(browser.encryptPayload, targetEngine);
        if (status) setHStatus(status);
      } catch (err) {
        setHError(err instanceof Error ? err.message : 'Failed to stop Headless engine.');
      } finally {
        setHInitializing(false);
        refreshHeadlessStatus();
      }
    },
    [browser, clearEngineSessionState, refreshHeadlessStatus]
  );

  const handleHeadlessEngineChange = useCallback(
    async (nextEngine: HeadlessEngineId) => {
      if (nextEngine === hEngineRef.current && headlessTabEnginesRef.current[activeTab.id] === nextEngine) {
        return;
      }

      hEngineRef.current = nextEngine;
      setHEngine(nextEngine);
      saveHeadlessEngine(nextEngine);
      setHError(null);

      if (!isScreenshotSupported(hStatusRef.current, nextEngine)) {
        setHRenderMode('dom');
        saveHeadlessRenderMode('dom');
      }

      // Reopen the active tab on the selected engine; replaceActive keeps only 1 engine running
      const reopenUrl =
        activeTab.proxyMode === 'headless' && activeTab.currentUrl
          ? activeTab.currentUrl
          : null;
      if (!reopenUrl) {
        refreshHeadlessStatus();
        return;
      }

      const prevEngine = headlessTabEnginesRef.current[activeTab.id];
      if (prevEngine && prevEngine !== nextEngine) {
        closeOrReleaseHeadlessTab(activeTab.id);
      }

      const nextSid = await ensureHeadlessSession(nextEngine);
      if (!nextSid) return;
      try {
        const htabId = await ensureHeadlessTabFor(nextSid, nextEngine, activeTab.id);
        browser.applyExternalNavigation(
          activeTab.id,
          reopenUrl,
          `headless:${nextEngine}:${htabId}`,
          'headless',
          { pushHistory: false }
        );
        const snap = await navigateHeadlessTab(nextSid, htabId, reopenUrl);
        setHeadlessNavHistory((prev) => ({
          ...prev,
          [activeTab.id]: { canGoBack: snap.canGoBack, canGoForward: snap.canGoForward },
        }));
        browser.applyExternalTabState(activeTab.id, {
          title: snap.title || snap.url,
          displayUrl: snap.url || reopenUrl,
          isLoading: snap.isLoading,
          error: snap.error,
        });
      } catch (err) {
        browser.applyExternalTabError(
          activeTab.id,
          err instanceof Error ? err.message : 'Failed to open page on selected engine.'
        );
      }
    },
    [
      activeTab.currentUrl,
      activeTab.id,
      activeTab.proxyMode,
      browser,
      closeOrReleaseHeadlessTab,
      ensureHeadlessSession,
      ensureHeadlessTabFor,
      refreshHeadlessStatus,
    ]
  );

  const handleToggleHeadlessBlockMedia = useCallback(async (enabled: boolean) => {
    setHBlockMedia(enabled);
    const sid = hSessionsRef.current[hEngineRef.current];
    if (!sid) return;
    try {
      const next = await setHeadlessBlockMedia(sid, enabled);
      setHBlockMedia(next);
    } catch (err) {
      setHError(err instanceof Error ? err.message : 'Failed to update media setting.');
    }
  }, []);

  const handleHeadlessStateUpdate = useCallback(
    (
      unifiedTabId: string,
      snap: HeadlessTabSnapshot,
      cookieCount: number,
      blockHeavyMedia: boolean
    ) => {
      setHCookieCount(cookieCount);
      setHBlockMedia(blockHeavyMedia);
      setHeadlessNavHistory((prev) => ({
        ...prev,
        [unifiedTabId]: { canGoBack: snap.canGoBack, canGoForward: snap.canGoForward },
      }));
      browser.applyExternalTabState(unifiedTabId, {
        title: snap.title || snap.url,
        displayUrl: snap.url,
        isLoading: snap.isLoading,
        error: snap.error,
        pushHistory: true,
      });
    },
    [browser]
  );

  const handleHeadlessError = useCallback(
    (unifiedTabId: string, message: string) => {
      browser.applyExternalTabError(unifiedTabId, message);
    },
    [browser]
  );

  const handleUserSubmit = useCallback(
    (raw: string, overrideMode?: ProxyMode) => {
      const resolved = resolveInputToUrlOrSearch(raw);
      if (!resolved.ok) {
        browser.applyExternalTabError(activeTab.id, resolved.reason);
        return;
      }
      const targetMode = overrideMode ?? mode;
      if (overrideMode) {
        setMode(overrideMode);
      }
      void navigateUnified(activeTab.id, resolved.normalizedUrl, {
        targetMode,
        pushHistory: true,
      });
    },
    [activeTab.id, browser, mode, navigateUnified]
  );

  const handleSearchNavigate = useCallback(
    (tabId: string, searchUrl: string) => {
      void navigateUnified(tabId, searchUrl, {
        targetMode: mode,
        pushHistory: true,
      });
    },
    [mode, navigateUnified]
  );

  const handleOpenSearchResult = useCallback(
    (tabId: string, url: string, options?: { newTab?: boolean }) => {
      const targetTabId = options?.newTab ? browser.createNewTab() : tabId;
      void navigateUnified(targetTabId, url, {
        targetMode: mode,
        pushHistory: true,
      });
    },
    [browser, mode, navigateUnified]
  );

  const handleSearchLoadingChange = useCallback(
    (tabId: string, isLoading: boolean) => {
      browser.applyExternalTabState(tabId, { isLoading });
    },
    [browser]
  );

  // Keyboard shortcuts for desktop browsing
  useEffect(() => {
    const handleKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable)
      );

      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey) {
        const key = ev.key.toLowerCase();
        if (key === 'l') {
          ev.preventDefault();
          const input = document.getElementById('horizon-url-input') as HTMLInputElement | null;
          input?.focus();
          input?.select();
          return;
        }
        if (key === 't') {
          ev.preventDefault();
          browser.createNewTab();
          return;
        }
        if (key === 'w') {
          ev.preventDefault();
          handleCloseTab(activeTab.id);
          return;
        }
        if (key === 'r' && activeTab.currentUrl) {
          ev.preventDefault();
          handleReload();
          return;
        }
      }

      if (ev.key === '/' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && !isEditable) {
        ev.preventDefault();
        const homeInput = document.getElementById('horizon-home-url-input') as HTMLInputElement | null;
        const barInput = document.getElementById('horizon-url-input') as HTMLInputElement | null;
        const el = homeInput ?? barInput;
        el?.focus();
        el?.select();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTab.currentUrl, activeTab.id, browser, handleCloseTab, handleReload]);

  const handleVbpStateUpdate = useCallback(
    (
      tabId: string,
      patch: {
        url?: string;
        title?: string;
        isLoading?: boolean;
        pushHistory?: boolean;
        cookieCount?: number;
      }
    ) => {
      if (typeof patch.cookieCount === 'number') {
        setVpCookieCount(patch.cookieCount);
      }
      browser.applyExternalTabState(tabId, {
        title: patch.title,
        displayUrl: patch.url,
        isLoading: patch.isLoading,
        pushHistory: patch.pushHistory,
      });
    },
    [browser]
  );

  const handleVbpRequestTokenRefresh = useCallback(() => {
    void ensureVBrowserPlusSession(true).then((next) => {
      if (next) {
        vbpCommandRef.current?.refreshToken(next.wispUrl, next.expiresAt);
      }
    });
  }, [ensureVBrowserPlusSession]);

  const handleVbpError = useCallback(
    (tabId: string | undefined, message: string) => {
      if (tabId) {
        browser.applyExternalTabError(tabId, message);
      } else {
        setVpError(message);
        if (activeTab.proxyMode === 'browser_plus') {
          browser.applyExternalTabError(activeTab.id, message);
        }
      }
    },
    [activeTab.id, activeTab.proxyMode, browser]
  );

  const handleDismissSessionError = useCallback(() => {
    if (mode === 'browser') {
      setVError(null);
    } else if (mode === 'browser_plus') {
      setVpError(null);
    } else if (mode === 'headless') {
      setHError(null);
    } else {
      browser.triggerKeyExchange();
    }
  }, [browser, mode]);

  const isReady =
    mode === 'html'
      ? browser.session.status === 'ready'
      : mode === 'headless'
        ? !hInitializing
        : mode === 'browser_plus'
          ? !vpInitializing && (vpConfig ? vpConfig.available : true)
          : !vInitializing;
  const sessionError =
    mode === 'html'
      ? browser.session.status === 'error'
        ? browser.session.error
        : null
      : mode === 'headless'
        ? hError
        : mode === 'browser_plus'
          ? vpError || (vpConfig && !vpConfig.available ? vpConfig.unavailableReason : null)
          : vError;
  const statusMessage =
    mode === 'html' && browser.session.status !== 'ready'
      ? browser.session.status === 'error'
        ? 'Connection failed'
        : 'Connecting...'
      : mode === 'browser' && vInitializing
        ? 'Connecting...'
      : mode === 'browser_plus' && vpInitializing
        ? 'Initializing HrzScram runtime...'
      : mode === 'headless' && hInitializing
        ? `Launching ${getHeadlessEngineLabel(hEngine)}...`
        : null;
  const activeCookieCount =
    mode === 'headless'
      ? hCookieCount
      : mode === 'browser_plus'
        ? vpCookieCount
        : vCookieCount;
  const activeCanClearCookies =
    mode === 'headless'
      ? Boolean(hSessionId && hCookieCount > 0)
      : mode === 'browser_plus'
        ? Boolean(vpActivated && vpCookieCount > 0)
        : Boolean(vSessionId && vCookieCount > 0);
  const effectiveCanGoBack =
    activeTab.proxySrc !== 'search' && activeTab.proxyMode === 'headless'
      ? Boolean(headlessNavHistory[activeTab.id]?.canGoBack)
      : browser.canGoBack;
  const effectiveCanGoForward =
    activeTab.proxySrc !== 'search' && activeTab.proxyMode === 'headless'
      ? Boolean(headlessNavHistory[activeTab.id]?.canGoForward)
      : browser.canGoForward;

  const allWallpapers = [...HOME_WALLPAPERS, ...customWallpapers];
  const activeWallpaper =
    allWallpapers.find((item) => item.id === wallpaperId) ?? HOME_WALLPAPERS[0];
  const isHome = !activeTab.proxySrc;
  const isSearchActive = activeTab.proxySrc === 'search' || isSearchUrl(activeTab.currentUrl);
  const showWallpaper = isHome || isSearchActive;

  const handleSelectWallpaper = useCallback(
    (id: string) => {
      if (id === wallpaperId) return;
      setPrevWallpaperId(wallpaperId);
      setWallpaperId(id);
      saveWallpaperId(id);
      if (fadeTimerRef.current !== null) {
        window.clearTimeout(fadeTimerRef.current);
      }
      fadeTimerRef.current = window.setTimeout(() => {
        setPrevWallpaperId(null);
        fadeTimerRef.current = null;
      }, 520);
    },
    [wallpaperId]
  );

  const handleUploadWallpaper = useCallback(
    async (file: File) => {
      const { wallpaper, allCustom } = await createCustomWallpaperFromFile(file);
      setCustomWallpapers(allCustom);
      handleSelectWallpaper(wallpaper.id);
    },
    [handleSelectWallpaper]
  );

  const handleDeleteCustomWallpaper = useCallback(
    (id: string) => {
      const nextCustom = removeCustomWallpaper(id);
      setCustomWallpapers(nextCustom);
      if (wallpaperId === id) {
        handleSelectWallpaper(HOME_WALLPAPERS[0].id);
      }
    },
    [handleSelectWallpaper, wallpaperId]
  );

  const handleRotateKeys = useCallback(async () => {
    if (isRotatingKey) return;
    setIsRotatingKey(true);
    try {
      browser.triggerKeyExchange();
      await initVBrowserSession();
    } finally {
      setIsRotatingKey(false);
    }
  }, [browser, initVBrowserSession, isRotatingKey]);

  const prevWallpaper = prevWallpaperId
    ? allWallpapers.find((item) => item.id === prevWallpaperId) ?? null
    : null;

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [libraryBookmarks, setLibraryBookmarks] = useState<BookmarkItem[]>([]);
  const [libraryHistory, setLibraryHistory] = useState<HistoryItem[]>([]);
  const lastRecordedUrlByTabRef = useRef<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    void Promise.all([listBookmarks(), listHistory()]).then(([bms, hist]) => {
      if (!active) return;
      setLibraryBookmarks(bms);
      setLibraryHistory(hist);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const normalized = normalizeLibraryUrl(activeTab.currentUrl);
    if (!normalized) return;

    const prevUrl = lastRecordedUrlByTabRef.current[activeTab.id];
    if (prevUrl !== normalized) {
      lastRecordedUrlByTabRef.current[activeTab.id] = normalized;
      void recordHistoryEntry(normalized, activeTab.title, activeTab.id).then((items) => {
        setLibraryHistory(items);
      });
      return;
    }

    if (activeTab.title && activeTab.title !== normalized) {
      void updateLatestHistoryTitle(normalized, activeTab.title).then((items) => {
        if (items) setLibraryHistory(items);
      });
    }
  }, [activeTab.currentUrl, activeTab.id, activeTab.title]);

  const normalizedActiveUrl = useMemo(
    () => normalizeLibraryUrl(activeTab.currentUrl),
    [activeTab.currentUrl]
  );

  const isActiveUrlBookmarked = useMemo(() => {
    if (!normalizedActiveUrl) return false;
    return libraryBookmarks.some((bm) => bm.url === normalizedActiveUrl);
  }, [libraryBookmarks, normalizedActiveUrl]);

  const handleToggleBookmark = useCallback(() => {
    if (!normalizedActiveUrl) return;
    void toggleBookmark(normalizedActiveUrl, activeTab.title).then(({ items }) => {
      setLibraryBookmarks(items);
    });
  }, [activeTab.title, normalizedActiveUrl]);

  const handleDeleteBookmark = useCallback((id: number) => {
    void deleteBookmarkById(id).then((items) => {
      setLibraryBookmarks(items);
    });
  }, []);

  const handleDeleteHistory = useCallback((id: number) => {
    void deleteHistoryById(id).then((items) => {
      setLibraryHistory(items);
    });
  }, []);

  const handleClearHistory = useCallback(() => {
    void clearAllHistory().then(() => {
      setLibraryHistory([]);
    });
  }, []);

  return (
    <div className="relative isolate flex h-screen w-screen flex-col overflow-hidden bg-neutral-950 text-white">
      <div
        className="pointer-events-none fixed inset-0 -z-10 overflow-hidden"
        style={{ backgroundImage: activeWallpaper.fallbackGradient }}
        aria-hidden="true"
      >
        {prevWallpaper && (
          <img
            key={`prev-${prevWallpaper.id}`}
            src={prevWallpaper.src}
            alt=""
            decoding="async"
            referrerPolicy="no-referrer"
            className={showWallpaper ? 'absolute inset-0 h-full w-full object-cover' : 'hidden'}
            style={{ objectPosition: prevWallpaper.objectPosition }}
          />
        )}
        <img
          key={activeWallpaper.id}
          src={activeWallpaper.src}
          alt=""
          decoding="async"
          fetchPriority="high"
          referrerPolicy="no-referrer"
          className={
            showWallpaper
              ? `absolute inset-0 h-full w-full object-cover ${prevWallpaper ? 'wallpaper-enter' : ''}`
              : 'hidden'
          }
          style={{ objectPosition: activeWallpaper.objectPosition }}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-500 ${
            isHome
              ? 'bg-gradient-to-r from-black/42 via-black/10 to-transparent'
              : isSearchActive
                ? 'bg-black/26'
                : 'bg-black/60'
          }`}
        />
        {isHome && (
          <div className="absolute inset-x-0 top-0 h-20 bg-gradient-to-b from-black/30 to-transparent" />
        )}
      </div>

      <div className="relative flex h-full w-full flex-col overflow-hidden">
        <TabStrip
          tabs={browser.tabs}
          activeTabId={activeTab.id}
          mode={mode}
          headlessRenderMode={hRenderMode}
          isHome={isHome}
          onSelectTab={handleSelectTab}
          onCreateTab={() => browser.createNewTab()}
          onCloseTab={handleCloseTab}
        />

        <AddressToolbar
          urlInput={activeTab.urlInput}
          currentUrl={activeTab.currentUrl}
          canGoBack={effectiveCanGoBack}
          canGoForward={effectiveCanGoForward}
          isLoading={activeTab.isLoading}
          isReady={isReady}
          session={browser.session}
          mode={mode}
          isHome={isHome}
          cookieCount={activeCookieCount}
          canClearCookies={activeCanClearCookies}
          isBookmarked={isActiveUrlBookmarked}
          canBookmark={Boolean(normalizedActiveUrl)}
          isDrawerOpen={isDrawerOpen}
          onModeChange={handleModeChange}
          onUrlInputChange={browser.setActiveUrlInput}
          onSubmitUrl={handleUserSubmit}
          onToggleBookmark={handleToggleBookmark}
          onToggleDrawer={() => setIsDrawerOpen((prev) => !prev)}
          onGoBack={handleGoBack}
          onGoForward={handleGoForward}
          onReload={handleReload}
          onGoHome={handleGoHome}
          onRotateKey={browser.triggerKeyExchange}
          onClearCookies={() => void handleClearCookies()}
          headlessStatus={hStatus}
          headlessEngine={hEngine}
          onHeadlessEngineChange={(next) => void handleHeadlessEngineChange(next)}
          headlessRenderMode={hRenderMode}
          onHeadlessRenderModeChange={(nextMode) => {
            setHRenderMode(nextMode);
            saveHeadlessRenderMode(nextMode);
          }}
          onStopHeadlessEngine={(engine) => void handleStopHeadlessEngine(engine)}
          onSettingsOpen={() => {
            refreshHeadlessStatus();
            refreshVBrowserPlusConfig();
          }}
          headlessBlockMedia={hBlockMedia}
          onToggleHeadlessBlockMedia={(enabled) => void handleToggleHeadlessBlockMedia(enabled)}
          wallpapers={allWallpapers}
          activeWallpaperId={activeWallpaper.id}
          onSelectWallpaper={handleSelectWallpaper}
          onUploadWallpaper={handleUploadWallpaper}
          onDeleteCustomWallpaper={handleDeleteCustomWallpaper}
          vbrowserPlusConfig={vpConfig}
        />

        <div className="relative flex flex-1 flex-col overflow-hidden">
          <ProxyViewport
            tabs={browser.tabs}
            activeTab={activeTab}
            mode={mode}
            isReady={isReady}
            statusMessage={statusMessage}
            sessionError={sessionError}
            registerTabIframe={browser.registerTabIframe}
            onQuickNavigate={handleUserSubmit}
            onIframeLoad={(tabId) => browser.clearTabLoading(tabId)}
            onDismissTabError={(tabId) => browser.clearTabError(tabId)}
            onDismissSessionError={handleDismissSessionError}
            onRotateKey={() => void handleRotateKeys()}
            isRotatingKey={isRotatingKey}
            onModeChange={handleModeChange}
            headlessStatus={hStatus}
            headlessSessionId={hSessionId}
            headlessEngine={hEngine}
            onHeadlessEngineChange={(next) => void handleHeadlessEngineChange(next)}
            headlessRenderMode={hRenderMode}
            headlessEngineLabel={getHeadlessEngineLabel(hEngine)}
            headlessBlockMedia={hBlockMedia}
            headlessTabMap={headlessTabMap}
            headlessTabSessions={headlessTabSessions}
            headlessTabEngines={headlessTabEngines}
            onHeadlessStateUpdate={handleHeadlessStateUpdate}
            onHeadlessNavStart={(tabId) => browser.applyExternalTabState(tabId, { isLoading: true, error: null })}
            onToggleHeadlessBlockMedia={(enabled) => void handleToggleHeadlessBlockMedia(enabled)}
            onSwitchRenderMode={(nextMode) => {
              setHRenderMode(nextMode);
              saveHeadlessRenderMode(nextMode);
            }}
            onHeadlessError={handleHeadlessError}
            vbrowserPlusConfig={vpConfig}
            vbrowserPlusSession={vpSession}
            vbrowserPlusActivated={vpActivated}
            vbrowserPlusCommandRef={vbpCommandRef}
            onVbpMounted={flushPendingVbpNavs}
            onVbpReady={(count) => setVpCookieCount(count)}
            onVbpStateUpdate={handleVbpStateUpdate}
            onVbpRequestTokenRefresh={handleVbpRequestTokenRefresh}
            onVbpCookiesCleared={() => setVpCookieCount(0)}
            onVbpError={handleVbpError}
            searchReloadKeys={searchReloadKeys}
            onSearchNavigate={handleSearchNavigate}
            onOpenSearchResult={handleOpenSearchResult}
            onSearchLoadingChange={handleSearchLoadingChange}
            encryptPayload={browser.encryptPayload}
            onGoHome={handleGoHome}
          />
          <SideDrawer
            isOpen={isDrawerOpen}
            bookmarks={libraryBookmarks}
            history={libraryHistory}
            onClose={() => setIsDrawerOpen(false)}
            onNavigate={(url) => handleUserSubmit(url)}
            onDeleteBookmark={handleDeleteBookmark}
            onDeleteHistory={handleDeleteHistory}
            onClearHistory={handleClearHistory}
          />
        </div>
      </div>

      {/* Hidden native bridge iframes for zero-Fetch ECDH handshake & SQLite state sync */}
      <iframe
        name={CRYPTO_BRIDGE_NAME}
        src={browser.cryptoBootstrapSrc || undefined}
        title="Crypto Handshake Bridge"
        className="hidden"
        aria-hidden="true"
      />
      <iframe
        name={STATE_BRIDGE_NAME}
        src={browser.stateSyncSrc || undefined}
        title="SQLite State Bridge"
        className="hidden"
        aria-hidden="true"
      />
    </div>
  );
}
