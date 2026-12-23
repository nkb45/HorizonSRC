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
import type { ProxyMode } from './core/types';
import { normalizeAndValidateClientUrl, resolveInputToUrlOrSearch } from './core/urlUtils';

export default function App() {
  const browser = useHorizonBrowser();
  const [mode, setMode] = useState<ProxyMode>('html');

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
    [browser, initVBrowserSession, mode]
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
      if (activeTab.currentUrl && activeTab.proxyMode !== nextMode) {
        void navigateUnified(activeTab.id, activeTab.currentUrl, {
          targetMode: nextMode,
          pushHistory: false,
          cacheBuster: Date.now(),
        });
      }
    },
    [activeTab.currentUrl, activeTab.id, activeTab.proxyMode, navigateUnified]
  );

  const handleGoBack = useCallback(() => {
    if (activeTab.historyIndex <= 0) return;
    const nextIdx = activeTab.historyIndex - 1;
    const targetUrl = activeTab.historyStack[nextIdx];
    const targetMode = activeTab.proxyMode ?? mode;
    void navigateUnified(activeTab.id, targetUrl, {
      targetMode,
      pushHistory: false,
      nextHistoryIndex: nextIdx,
    });
  }, [activeTab, mode, navigateUnified]);

  const handleGoForward = useCallback(() => {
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
  }, [activeTab, mode, navigateUnified]);

  const handleReload = useCallback(() => {
    if (!activeTab.currentUrl) return;
    const targetMode = activeTab.proxyMode ?? mode;
    void navigateUnified(activeTab.id, activeTab.currentUrl, {
      targetMode,
      pushHistory: false,
      cacheBuster: Date.now(),
    });
  }, [activeTab, mode, navigateUnified]);

  const handleClearCookies = useCallback(async () => {
    if (!vSessionId) return;
    const ok = await clearBrowserSessionCookies(vSessionId);
    if (ok) setVCookieCount(0);
  }, [vSessionId]);

  const handleUserSubmit = useCallback(
    (raw: string) => {
      const resolved = resolveInputToUrlOrSearch(raw);
      if (!resolved.ok) {
        browser.applyExternalTabError(activeTab.id, resolved.reason);
        return;
      }
      void navigateUnified(activeTab.id, resolved.normalizedUrl, {
        targetMode: mode,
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
          browser.closeTab(activeTab.id);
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
  }, [activeTab.currentUrl, activeTab.id, browser, handleReload]);

  const handleDismissSessionError = useCallback(() => {
    if (mode === 'browser') {
      setVError(null);
    } else {
      browser.triggerKeyExchange();
    }
  }, [browser, mode]);

  const isReady = mode === 'html' ? browser.session.status === 'ready' : !vInitializing;
  const sessionError =
    mode === 'html'
      ? browser.session.status === 'error'
        ? browser.session.error
        : null
      : vError;
  const statusMessage =
    mode === 'html' && browser.session.status !== 'ready'
      ? browser.session.status === 'error'
        ? 'Connection failed'
        : 'Connecting...'
      : mode === 'browser' && vInitializing
        ? 'Connecting...'
        : null;

  return (
    <div className="relative isolate flex h-screen w-screen flex-col overflow-hidden bg-neutral-950 text-white">
      <div className="pointer-events-none fixed inset-0 -z-10" aria-hidden="true">
        <img
          src="/assets/aistudio/Winter-sunrise-at-Bled-lake-with-snow-on-the-trees_eeaf670a.jpg"
          alt=""
          className="h-full w-full object-cover object-center brightness-[0.58]"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-black/58 via-black/42 to-black/62" />
      </div>

      <div className="relative flex h-full w-full flex-col overflow-hidden">
        <TabStrip
          tabs={browser.tabs}
          activeTabId={activeTab.id}
          mode={mode}
          onSelectTab={handleSelectTab}
          onCreateTab={() => browser.createNewTab()}
          onCloseTab={browser.closeTab}
        />

        <AddressToolbar
          urlInput={activeTab.urlInput}
          currentUrl={activeTab.currentUrl}
          canGoBack={browser.canGoBack}
          canGoForward={browser.canGoForward}
          isLoading={activeTab.isLoading}
          isReady={isReady}
          session={browser.session}
          mode={mode}
          cookieCount={vCookieCount}
          canClearCookies={Boolean(vSessionId && vCookieCount > 0)}
          onModeChange={handleModeChange}
          onUrlInputChange={browser.setActiveUrlInput}
          onSubmitUrl={handleUserSubmit}
          onGoBack={handleGoBack}
          onGoForward={handleGoForward}
          onReload={handleReload}
          onGoHome={() => browser.resetTabHome(activeTab.id)}
          onRotateKey={browser.triggerKeyExchange}
          onClearCookies={() => void handleClearCookies()}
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
