import { useCallback, useEffect, useRef, useState } from 'react';
import { AddressToolbar } from './components/AddressToolbar';
import { ProxyViewport } from './components/ProxyViewport';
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
  getHeadlessStatus,
  type HeadlessEngineId,
  type HeadlessStatusSnapshot,
  type HeadlessTabSnapshot,
  navigateHeadlessTab,
  performHeadlessAction,
  setHeadlessBlockMedia,
} from './core/headlessClient';
import type { ProxyMode } from './core/types';
import { normalizeAndValidateClientUrl, resolveInputToUrlOrSearch } from './core/urlUtils';
import {
  HOME_WALLPAPERS,
  loadSavedWallpaperId,
  saveWallpaperId,
} from './core/wallpapers';

export default function App() {
  const browser = useHorizonBrowser();
  const [mode, setMode] = useState<ProxyMode>('browser');
  const [wallpaperId, setWallpaperId] = useState<string>(() => loadSavedWallpaperId());
  const [prevWallpaperId, setPrevWallpaperId] = useState<string | null>(null);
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
      setVError(err instanceof Error ? err.message : 'VBroser session initialization failed.');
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

  // Independent Headless session (strictly 1 browser engine active at a time)
  const [hSessionId, setHSessionId] = useState<string | null>(null);
  const [hEngine, setHEngine] = useState<HeadlessEngineId>('chromium');
  const [hCookieCount, setHCookieCount] = useState<number>(0);
  const [hBlockMedia, setHBlockMedia] = useState<boolean>(true);
  const [hStatus, setHStatus] = useState<HeadlessStatusSnapshot | null>(null);
  const [hInitializing, setHInitializing] = useState<boolean>(false);
  const [hError, setHError] = useState<string | null>(null);
  const [headlessTabMap, setHeadlessTabMap] = useState<Record<string, string>>({});
  const [headlessNavHistory, setHeadlessNavHistory] = useState<
    Record<string, { canGoBack: boolean; canGoForward: boolean }>
  >({});

  const hSessionIdRef = useRef<string | null>(null);
  hSessionIdRef.current = hSessionId;
  const hEngineRef = useRef<HeadlessEngineId>('chromium');
  hEngineRef.current = hEngine;
  const headlessTabMapRef = useRef<Record<string, string>>({});
  headlessTabMapRef.current = headlessTabMap;
  const hDestroyPromiseRef = useRef<Promise<void> | null>(null);
  const hSessionGenRef = useRef<number>(0);
  const hLastErrorRef = useRef<string | null>(null);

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
        const preferred =
          status.engines.find((e) => e.id === status.defaultEngine && e.available) ??
          status.engines.find((e) => e.available);
        if (preferred) {
          hEngineRef.current = preferred.id;
          setHEngine(preferred.id);
        }
      }
    });
  }, []);

  useEffect(() => {
    const onPageExit = () => {
      if (hSessionIdRef.current) {
        destroyHeadlessSessionBeacon(hSessionIdRef.current);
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
    async (sid: string) => {
      const task = (async () => {
        if (hDestroyPromiseRef.current) {
          await hDestroyPromiseRef.current.catch(() => {});
        }
        await destroyHeadlessSession(sid);
      })();
      hDestroyPromiseRef.current = task;
      try {
        await task;
      } finally {
        if (hDestroyPromiseRef.current === task) {
          hDestroyPromiseRef.current = null;
        }
      }
    },
    []
  );

  const closeOrReleaseHeadlessTab = useCallback(
    (tabId: string) => {
      const hsid = hSessionIdRef.current;
      const htabId = headlessTabMapRef.current[tabId];
      if (!htabId) return;

      const nextMap = { ...headlessTabMapRef.current };
      delete nextMap[tabId];
      headlessTabMapRef.current = nextMap;
      setHeadlessTabMap(nextMap);
      setHeadlessNavHistory((prev) => {
        const next = { ...prev };
        delete next[tabId];
        return next;
      });

      if (!hsid) return;

      const remaining = Object.keys(nextMap).length;
      if (remaining === 0) {
        // Last headless tab closed — tear down the session & active engine immediately
        hSessionGenRef.current += 1;
        hSessionIdRef.current = null;
        setHSessionId(null);
        setHCookieCount(0);
        void destroySessionTracked(hsid).finally(() => {
          refreshHeadlessStatus();
        });
      } else {
        void closeHeadlessTab(hsid, htabId).then((res) => {
          if (res.sessionDestroyed && hSessionIdRef.current === hsid) {
            hSessionIdRef.current = null;
            setHSessionId(null);
            setHCookieCount(0);
          }
          refreshHeadlessStatus();
        });
      }
    },
    [destroySessionTracked, refreshHeadlessStatus]
  );

  const ensureHeadlessSession = useCallback(
    async (requestedEngine?: HeadlessEngineId, replaceActive = false) => {
      const targetEngine = requestedEngine ?? hEngineRef.current;
      if (hSessionIdRef.current && !replaceActive && hEngineRef.current === targetEngine) {
        return hSessionIdRef.current;
      }
      const myGen = ++hSessionGenRef.current;
      setHInitializing(true);
      setHError(null);
      hLastErrorRef.current = null;
      try {
        if (hDestroyPromiseRef.current) {
          await hDestroyPromiseRef.current.catch(() => {});
        }
        if (myGen !== hSessionGenRef.current) {
          return null;
        }
        const created = await createHeadlessSession({
          engine: targetEngine,
          replaceActive,
        });
        if (myGen !== hSessionGenRef.current) {
          void destroySessionTracked(created.sessionId).finally(() => {
            refreshHeadlessStatus();
          });
          return null;
        }
        hSessionIdRef.current = created.sessionId;
        hEngineRef.current = created.engine;
        setHSessionId(created.sessionId);
        setHEngine(created.engine);
        setHCookieCount(created.cookieCount);
        setHBlockMedia(created.blockHeavyMedia);
        refreshHeadlessStatus();
        return created.sessionId;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Headless browser unavailable.';
        hLastErrorRef.current = message;
        if (myGen === hSessionGenRef.current) {
          setHError(message);
        }
        refreshHeadlessStatus();
        return null;
      } finally {
        if (myGen === hSessionGenRef.current) {
          setHInitializing(false);
        }
      }
    },
    [destroySessionTracked, refreshHeadlessStatus]
  );

  const ensureHeadlessTabFor = useCallback(
    async (sid: string, unifiedTabId: string): Promise<string> => {
      const existing = headlessTabMapRef.current[unifiedTabId];
      if (existing) return existing;
      const created = await createHeadlessTab(sid, `hl-${unifiedTabId.replace(/[^a-zA-Z0-9_-]/g, '')}`);
      const nextMap = { ...headlessTabMapRef.current, [unifiedTabId]: created.tabId };
      headlessTabMapRef.current = nextMap;
      setHeadlessTabMap(nextMap);
      return created.tabId;
    },
    []
  );

  const navigateUnified = useCallback(
    async (
      tabId: string,
      rawUrl: string,
      options: {
        targetMode?: ProxyMode;
        pushHistory?: boolean;
        nextHistoryIndex?: number;
        cacheBuster?: number;
      } = {}
    ) => {
      const activeMode = options.targetMode ?? mode;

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
        const attemptHeadlessNav = async (allowRetry: boolean): Promise<void> => {
          const hsid = await ensureHeadlessSession();
          if (!hsid) {
            browser.applyExternalTabError(
              tabId,
              hLastErrorRef.current || 'Headless session unavailable.'
            );
            return;
          }
          try {
            setHError(null);
            const htabId = await ensureHeadlessTabFor(hsid, tabId);
            // Mark tab immediately as active headless view while Chromium loads the page
            browser.applyExternalNavigation(
              tabId,
              validation.normalizedUrl,
              `headless:${htabId}`,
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
              hSessionIdRef.current = null;
              setHSessionId(null);
              const nextMap = { ...headlessTabMapRef.current };
              delete nextMap[tabId];
              headlessTabMapRef.current = nextMap;
              setHeadlessTabMap(nextMap);
              await attemptHeadlessNav(false);
              return;
            }
            browser.applyExternalTabError(tabId, msg);
          }
        };
        await attemptHeadlessNav(true);
        return;
      }

      let sid = vSessionIdRef.current;
      if (!sid) {
        sid = await initVBrowserSession();
        if (!sid) {
          browser.applyExternalTabError(tabId, 'VBroser session unavailable.');
          return;
        }
      }

      try {
        setVError(null);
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
    [browser, ensureHeadlessSession, ensureHeadlessTabFor, initVBrowserSession, mode]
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

  // Listen for VBroser iframe postMessages scoped to each unified tabId
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
      if (typeof data.tabId !== 'string') return;
      if (!data.type.startsWith('HORIZON_BROWSER_')) return;
      if (!isSourceForTabRef.current(data.tabId, event.source)) return;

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

  // Keep global selector synced when switching across tabs that were loaded in different modes
  const handleSelectTab = useCallback(
    (tabId: string) => {
      browser.selectTab(tabId);
      const target = browser.tabs.find((t) => t.id === tabId);
      if (target?.proxyMode) {
        setMode(target.proxyMode);
      }
    },
    [browser]
  );

  // Switch proxy mode — and immediately reload the currently open site in the new mode
  const handleModeChange = useCallback(
    (nextMode: ProxyMode) => {
      setMode(nextMode);
      if (nextMode === 'headless') {
        refreshHeadlessStatus();
      } else if (activeTab.proxyMode === 'headless' || headlessTabMapRef.current[activeTab.id]) {
        // Release the active tab's headless page (and engine if it was the last one)
        closeOrReleaseHeadlessTab(activeTab.id);
      }
      if (activeTab.currentUrl && activeTab.proxyMode !== nextMode) {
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
      closeOrReleaseHeadlessTab,
      navigateUnified,
      refreshHeadlessStatus,
    ]
  );

  const runHeadlessHistoryAction = useCallback(
    async (tabId: string, action: 'back' | 'forward' | 'reload') => {
      const hsid = hSessionIdRef.current;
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
    if (activeTab.proxyMode === 'headless') {
      void runHeadlessHistoryAction(activeTab.id, 'back');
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
  }, [activeTab, mode, navigateUnified, runHeadlessHistoryAction]);

  const handleGoForward = useCallback(() => {
    if (activeTab.proxyMode === 'headless') {
      void runHeadlessHistoryAction(activeTab.id, 'forward');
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
  }, [activeTab, mode, navigateUnified, runHeadlessHistoryAction]);

  const handleReload = useCallback(() => {
    if (!activeTab.currentUrl) return;
    if (activeTab.proxyMode === 'headless') {
      void runHeadlessHistoryAction(activeTab.id, 'reload');
      return;
    }
    const targetMode = activeTab.proxyMode ?? mode;
    void navigateUnified(activeTab.id, activeTab.currentUrl, {
      targetMode,
      pushHistory: false,
      cacheBuster: Date.now(),
    });
  }, [activeTab, mode, navigateUnified, runHeadlessHistoryAction]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      closeOrReleaseHeadlessTab(tabId);
      browser.closeTab(tabId);
    },
    [browser, closeOrReleaseHeadlessTab]
  );

  const handleGoHome = useCallback(() => {
    closeOrReleaseHeadlessTab(activeTab.id);
    browser.resetTabHome(activeTab.id);
  }, [activeTab.id, browser, closeOrReleaseHeadlessTab]);

  const handleClearCookies = useCallback(async () => {
    if (mode === 'headless') {
      if (!hSessionId) return;
      const ok = await clearHeadlessCookies(hSessionId);
      if (ok) setHCookieCount(0);
      return;
    }
    if (!vSessionId) return;
    const ok = await clearBrowserSessionCookies(vSessionId);
    if (ok) setVCookieCount(0);
  }, [hSessionId, mode, vSessionId]);

  const handleHeadlessEngineChange = useCallback(
    async (nextEngine: HeadlessEngineId) => {
      if (nextEngine === hEngineRef.current) return;
      const prevSid = hSessionIdRef.current;
      const reopenUrl =
        activeTab.proxyMode === 'headless' && activeTab.currentUrl
          ? activeTab.currentUrl
          : null;
      const staleHeadlessTabs = browser.tabs.filter(
        (t) => t.proxyMode === 'headless' && (t.id !== activeTab.id || !reopenUrl)
      );

      // Clear local tab mappings and close the previous engine strictly before launching the next one
      hSessionGenRef.current += 1;
      setHError(null);
      setHInitializing(Boolean(prevSid || reopenUrl));
      setHeadlessTabMap({});
      setHeadlessNavHistory({});
      headlessTabMapRef.current = {};
      hSessionIdRef.current = null;
      setHSessionId(null);
      setHCookieCount(0);
      hEngineRef.current = nextEngine;
      setHEngine(nextEngine);

      for (const staleTab of staleHeadlessTabs) {
        browser.resetTabHome(staleTab.id);
      }

      if (prevSid) {
        await destroySessionTracked(prevSid);
      }
      refreshHeadlessStatus();

      if (reopenUrl) {
        const nextSid = await ensureHeadlessSession(nextEngine, true);
        if (!nextSid) return;
        try {
          const htabId = await ensureHeadlessTabFor(nextSid, activeTab.id);
          browser.applyExternalNavigation(
            activeTab.id,
            reopenUrl,
            `headless:${htabId}`,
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
            err instanceof Error ? err.message : 'Failed to reopen page on new engine.'
          );
        }
      } else {
        setHInitializing(false);
      }
    },
    [
      activeTab.currentUrl,
      activeTab.id,
      activeTab.proxyMode,
      browser,
      destroySessionTracked,
      ensureHeadlessSession,
      ensureHeadlessTabFor,
      refreshHeadlessStatus,
    ]
  );


  const handleToggleHeadlessBlockMedia = useCallback(async (enabled: boolean) => {
    setHBlockMedia(enabled);
    if (!hSessionIdRef.current) return;
    try {
      const next = await setHeadlessBlockMedia(hSessionIdRef.current, enabled);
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

  const handleDismissSessionError = useCallback(() => {
    if (mode === 'browser') {
      setVError(null);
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
        : !vInitializing;
  const sessionError =
    mode === 'html'
      ? browser.session.status === 'error'
        ? browser.session.error
        : null
      : mode === 'headless'
        ? hError
        : vError;
  const statusMessage =
    mode === 'html' && browser.session.status !== 'ready'
      ? browser.session.status === 'error'
        ? 'Connection failed'
        : 'Connecting...'
      : mode === 'browser' && vInitializing
        ? 'Connecting...'
        : mode === 'headless' && hInitializing
          ? hEngine === 'obscura'
            ? 'Launching Obscura...'
            : 'Launching Chromium...'
          : null;
  const activeCookieCount = mode === 'headless' ? hCookieCount : vCookieCount;
  const activeCanClearCookies =
    mode === 'headless'
      ? Boolean(hSessionId && hCookieCount > 0)
      : Boolean(vSessionId && vCookieCount > 0);
  const effectiveCanGoBack =
    activeTab.proxyMode === 'headless'
      ? Boolean(headlessNavHistory[activeTab.id]?.canGoBack)
      : browser.canGoBack;
  const effectiveCanGoForward =
    activeTab.proxyMode === 'headless'
      ? Boolean(headlessNavHistory[activeTab.id]?.canGoForward)
      : browser.canGoForward;

  const activeWallpaper =
    HOME_WALLPAPERS.find((item) => item.id === wallpaperId) ?? HOME_WALLPAPERS[0];
  const isHome = !activeTab.proxySrc;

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

  const prevWallpaper = prevWallpaperId
    ? HOME_WALLPAPERS.find((item) => item.id === prevWallpaperId) ?? null
    : null;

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
            className={isHome ? 'absolute inset-0 h-full w-full object-cover' : 'hidden'}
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
            isHome
              ? `absolute inset-0 h-full w-full object-cover ${prevWallpaper ? 'wallpaper-enter' : ''}`
              : 'hidden'
          }
          style={{ objectPosition: activeWallpaper.objectPosition }}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-500 ${
            isHome
              ? 'bg-gradient-to-r from-black/42 via-black/10 to-transparent'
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
          onModeChange={handleModeChange}
          onUrlInputChange={browser.setActiveUrlInput}
          onSubmitUrl={handleUserSubmit}
          onGoBack={handleGoBack}
          onGoForward={handleGoForward}
          onReload={handleReload}
          onGoHome={handleGoHome}
          onRotateKey={browser.triggerKeyExchange}
          onClearCookies={() => void handleClearCookies()}
          headlessStatus={hStatus}
          headlessEngine={hEngine}
          onHeadlessEngineChange={(next) => void handleHeadlessEngineChange(next)}
          headlessBlockMedia={hBlockMedia}
          onToggleHeadlessBlockMedia={(enabled) => void handleToggleHeadlessBlockMedia(enabled)}
          wallpapers={HOME_WALLPAPERS}
          activeWallpaperId={activeWallpaper.id}
          onSelectWallpaper={handleSelectWallpaper}
        />

        <div className="flex flex-1 flex-col overflow-hidden">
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
            headlessSessionId={hSessionId}
            headlessBlockMedia={hBlockMedia}
            headlessTabMap={headlessTabMap}
            onHeadlessStateUpdate={handleHeadlessStateUpdate}
            onToggleHeadlessBlockMedia={(enabled) => void handleToggleHeadlessBlockMedia(enabled)}
            onHeadlessError={handleHeadlessError}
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
