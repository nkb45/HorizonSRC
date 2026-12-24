import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  buildGetProxyUrl,
  CRYPTO_BRIDGE_NAME,
  STATE_BRIDGE_NAME,
  submitHiddenFormPost,
} from './bridgeTransport';
import {
  deriveAes256GcmKey,
  encryptUrlWithAesGcm,
  generateClientEcdhKeyPair,
} from './cryptoClient';
import type {
  BookmarkItem,
  BrowserTab,
  HistoryItem,
  PersistedTabItem,
  ProxyMode,
  SessionState,
} from './types';
import { normalizeAndValidateClientUrl } from './urlUtils';

export interface TabsState {
  tabs: BrowserTab[];
  activeTabId: string;
}

export type TabsAction =
  | { type: 'CREATE_TAB'; id: string; initialUrl?: string; title?: string }
  | { type: 'CLOSE_TAB'; id: string; fallbackId: string }
  | { type: 'SELECT_TAB'; id: string }
  | { type: 'SET_URL_INPUT'; id: string; value: string }
  | {
      type: 'START_NAVIGATION';
      id: string;
      targetUrl: string;
      proxySrc: string;
      proxyMode?: ProxyMode;
      pushHistory: boolean;
      nextHistoryIndex?: number;
    }
  | {
      type: 'PAGE_LOADED_META';
      id: string;
      title: string;
      displayUrl: string;
    }
  | { type: 'SET_TAB_URL_DISPLAY'; id: string; displayUrl: string }
  | { type: 'CLEAR_TAB_LOADING'; id: string }
  | { type: 'RESET_TAB_HOME'; id: string }
  | { type: 'CLEAR_TAB_ERROR'; id: string }
  | { type: 'SET_TAB_ERROR'; id: string; error: string }
  | {
      type: 'SET_EXTERNAL_TAB_STATE';
      id: string;
      title?: string;
      displayUrl?: string;
      isLoading?: boolean;
      error?: string | null;
      pushHistory?: boolean;
    }
  | { type: 'RESTORE_SAVED_TABS'; saved: PersistedTabItem[] };

export function createEmptyTab(id: string, title: string = 'New Tab'): BrowserTab {
  return {
    id,
    title,
    urlInput: '',
    currentUrl: '',
    proxySrc: '',
    historyStack: [],
    historyIndex: -1,
    isLoading: false,
    error: null,
  };
}

export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case 'CREATE_TAB': {
      const tab = createEmptyTab(action.id, action.title || 'New Tab');
      if (action.initialUrl) {
        tab.urlInput = action.initialUrl;
      }
      return {
        tabs: [...state.tabs, tab],
        activeTabId: tab.id,
      };
    }

    case 'CLOSE_TAB': {
      if (state.tabs.length <= 1) {
        const fresh = createEmptyTab(action.fallbackId);
        return { tabs: [fresh], activeTabId: fresh.id };
      }
      const idx = state.tabs.findIndex((t) => t.id === action.id);
      const remaining = state.tabs.filter((t) => t.id !== action.id);
      let nextActive = state.activeTabId;
      if (state.activeTabId === action.id) {
        const pickIdx = Math.min(Math.max(0, idx - 1), remaining.length - 1);
        nextActive = remaining[pickIdx].id;
      }
      return { tabs: remaining, activeTabId: nextActive };
    }

    case 'SELECT_TAB': {
      if (!state.tabs.some((t) => t.id === action.id)) return state;
      return { ...state, activeTabId: action.id };
    }

    case 'SET_URL_INPUT': {
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.id ? { ...t, urlInput: action.value, error: null } : t
        ),
      };
    }

    case 'START_NAVIGATION': {
      return {
        ...state,
        tabs: state.tabs.map((t) => {
          if (t.id !== action.id) return t;
          let nextStack = t.historyStack;
          let nextIdx = t.historyIndex;

          if (action.pushHistory) {
            const truncated = t.historyStack.slice(0, t.historyIndex + 1);
            if (truncated[truncated.length - 1] !== action.targetUrl) {
              nextStack = [...truncated, action.targetUrl];
              nextIdx = nextStack.length - 1;
            } else {
              nextStack = truncated;
              nextIdx = truncated.length - 1;
            }
          } else if (action.nextHistoryIndex !== undefined) {
            nextIdx = action.nextHistoryIndex;
          }

          return {
            ...t,
            urlInput: action.targetUrl,
            currentUrl: action.targetUrl,
            proxySrc: action.proxySrc,
            proxyMode: action.proxyMode ?? t.proxyMode,
            historyStack: nextStack,
            historyIndex: nextIdx,
            isLoading: true,
            error: null,
          };
        }),
      };
    }

    case 'PAGE_LOADED_META': {
      return {
        ...state,
        tabs: state.tabs.map((t) => {
          if (t.id !== action.id) return t;
          const cleanUrl = action.displayUrl || t.currentUrl;
          let nextStack = t.historyStack;
          let nextIdx = t.historyIndex;

          // If navigation happened via clicking a link inside the proxied page, push it onto tab history
          if (cleanUrl && t.historyStack[t.historyIndex] !== cleanUrl) {
            const truncated = t.historyStack.slice(0, t.historyIndex + 1);
            nextStack = [...truncated, cleanUrl];
            nextIdx = nextStack.length - 1;
          }

          return {
            ...t,
            title: action.title || cleanUrl || t.title,
            urlInput: cleanUrl || t.urlInput,
            currentUrl: cleanUrl,
            historyStack: nextStack,
            historyIndex: nextIdx,
            isLoading: false,
            error: null,
          };
        }),
      };
    }

    case 'SET_TAB_URL_DISPLAY': {
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.id
            ? {
                ...t,
                urlInput: action.displayUrl || t.urlInput,
                currentUrl: action.displayUrl || t.currentUrl,
              }
            : t
        ),
      };
    }

    case 'CLEAR_TAB_LOADING': {
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === action.id && t.isLoading ? { ...t, isLoading: false } : t)),
      };
    }

    case 'RESET_TAB_HOME': {
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.id
            ? {
                ...t,
                title: 'New Tab',
                urlInput: '',
                currentUrl: '',
                proxySrc: '',
                proxyMode: undefined,
                isLoading: false,
                error: null,
              }
            : t
        ),
      };
    }

    case 'CLEAR_TAB_ERROR': {
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === action.id ? { ...t, error: null } : t)),
      };
    }

    case 'SET_TAB_ERROR': {
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.id ? { ...t, isLoading: false, error: action.error } : t
        ),
      };
    }

    case 'SET_EXTERNAL_TAB_STATE': {
      return {
        ...state,
        tabs: state.tabs.map((t) => {
          if (t.id !== action.id) return t;
          const nextUrl = action.displayUrl || t.currentUrl;
          let nextStack = t.historyStack;
          let nextIdx = t.historyIndex;
          if (action.pushHistory && nextUrl && t.historyStack[t.historyIndex] !== nextUrl) {
            if (t.historyIndex > 0 && t.historyStack[t.historyIndex - 1] === nextUrl) {
              nextIdx = t.historyIndex - 1;
            } else if (
              t.historyIndex >= 0 &&
              t.historyIndex < t.historyStack.length - 1 &&
              t.historyStack[t.historyIndex + 1] === nextUrl
            ) {
              nextIdx = t.historyIndex + 1;
            } else {
              const truncated = t.historyStack.slice(0, t.historyIndex + 1);
              nextStack = [...truncated, nextUrl];
              nextIdx = nextStack.length - 1;
            }
          }
          return {
            ...t,
            title: action.title ?? t.title,
            urlInput: nextUrl || t.urlInput,
            currentUrl: nextUrl,
            isLoading: action.isLoading ?? t.isLoading,
            error: action.error !== undefined ? action.error : t.error,
            historyStack: nextStack,
            historyIndex: nextIdx,
          };
        }),
      };
    }

    case 'RESTORE_SAVED_TABS': {
      if (action.saved.length === 0) return state;
      const restored: BrowserTab[] = action.saved.map((item) => ({
        id: item.id,
        title: item.title || 'Saved Tab',
        urlInput: item.url || '',
        currentUrl: item.url || '',
        proxySrc: '',
        historyStack: item.url ? [item.url] : [],
        historyIndex: item.url ? 0 : -1,
        isLoading: false,
        error: null,
      }));
      const active = action.saved.find((s) => s.isActive)?.id || restored[0].id;
      return { tabs: restored, activeTabId: active };
    }

    default:
      return state;
  }
}

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tab-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function useHorizonBrowser() {
  const initialTabIdRef = useRef<string>(generateTabId());
  const [tabsState, dispatch] = useReducer(tabsReducer, undefined, () => ({
    tabs: [createEmptyTab(initialTabIdRef.current)],
    activeTabId: initialTabIdRef.current,
  }));

  const [session, setSession] = useState<SessionState>({
    status: 'initializing',
    sessionId: null,
    csrfSecret: null,
    expiresAt: null,
    error: null,
  });

  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [cryptoBootstrapSrc, setCryptoBootstrapSrc] = useState<string>('');
  const [stateSyncSrc, setStateSyncSrc] = useState<string>('');
  const hasRestoredTabsRef = useRef(false);

  const aesKeyRef = useRef<CryptoKey | null>(null);
  const pendingAesKeyRef = useRef<CryptoKey | null>(null);
  const handshakeAttemptRef = useRef<number>(0);
  const fallbackAbortRef = useRef<AbortController | null>(null);
  const iframeMapRef = useRef<Map<string, HTMLIFrameElement>>(new Map());
  const sessionRef = useRef<SessionState>(session);
  sessionRef.current = session;
  const navigateTabRef = useRef<
    | ((
        tabId: string,
        rawUrl: string,
        options?: { pushHistory?: boolean; nextHistoryIndex?: number; cacheBuster?: number }
      ) => Promise<void>)
    | null
  >(null);

  const registerTabIframe = useCallback((tabId: string, el: HTMLIFrameElement | null) => {
    if (el) {
      iframeMapRef.current.set(tabId, el);
    } else {
      iframeMapRef.current.delete(tabId);
    }
  }, []);

  const isSourceForTab = useCallback((tabId: string, source: MessageEventSource | null) => {
    if (!source) return false;
    const expected = iframeMapRef.current.get(tabId);
    return Boolean(expected && source === expected.contentWindow);
  }, []);

  const requestStateSync = useCallback((sid: string) => {
    setStateSyncSrc(`/api/state/sync?sid=${encodeURIComponent(sid)}&ts=${Date.now()}`);
  }, []);

  const isSessionReady = useCallback(() => sessionRef.current.status === 'ready', []);

  const performJsonKeyExchangeFallback = useCallback(
    async (attemptId: number) => {
      if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
        return;
      }

      fallbackAbortRef.current?.abort();
      const controller = new AbortController();
      fallbackAbortRef.current = controller;

      try {
        const bootRes = await fetch(`/api/crypto/bootstrap?format=json&ts=${Date.now()}`, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!bootRes.ok) {
          throw new Error(`Bootstrap failed (${bootRes.status}).`);
        }
        const bootData = (await bootRes.json()) as {
          keyId?: string;
          serverPublicKey?: string;
        };
        if (typeof bootData.keyId !== 'string' || typeof bootData.serverPublicKey !== 'string') {
          throw new Error('Invalid key bootstrap response.');
        }

        if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
          return;
        }

        setSession((prev) =>
          prev.status === 'ready' ? prev : { ...prev, status: 'exchanging', error: null }
        );

        const clientPair = await generateClientEcdhKeyPair();
        const aesKey = await deriveAes256GcmKey(
          clientPair.privateKey,
          bootData.serverPublicKey,
          bootData.keyId
        );

        if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
          return;
        }

        const exchangeRes = await fetch('/api/crypto/exchange?format=json', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            keyId: bootData.keyId,
            clientPublicKey: clientPair.publicKeyBase64Url,
          }),
          signal: controller.signal,
        });
        const exData = (await exchangeRes.json().catch(() => null)) as {
          sessionId?: string;
          csrfSecret?: string;
          expiresAt?: number;
          error?: string;
        } | null;

        if (!exchangeRes.ok || !exData?.sessionId || !exData?.csrfSecret) {
          throw new Error(exData?.error || `Key exchange failed (${exchangeRes.status}).`);
        }

        if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
          return;
        }

        aesKeyRef.current = aesKey;
        pendingAesKeyRef.current = null;
        setSession({
          status: 'ready',
          sessionId: exData.sessionId,
          csrfSecret: exData.csrfSecret,
          expiresAt: typeof exData.expiresAt === 'number' ? exData.expiresAt : null,
          error: null,
        });
        requestStateSync(exData.sessionId);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
          return;
        }
        pendingAesKeyRef.current = null;
        setSession({
          status: 'error',
          sessionId: null,
          csrfSecret: null,
          expiresAt: null,
          error: err instanceof Error ? err.message : 'Key exchange failed.',
        });
      }
    },
    [isSessionReady, requestStateSync]
  );

  const triggerKeyExchange = useCallback(() => {
    handshakeAttemptRef.current += 1;
    fallbackAbortRef.current?.abort();
    fallbackAbortRef.current = null;
    aesKeyRef.current = null;
    pendingAesKeyRef.current = null;
    setSession({
      status: 'initializing',
      sessionId: null,
      csrfSecret: null,
      expiresAt: null,
      error: null,
    });
    setCryptoBootstrapSrc(`/api/crypto/bootstrap?ts=${Date.now()}`);
  }, []);

  // Fall back to direct same-origin JSON handshake if the hidden iframe bridge stalls,
  // and keep a generous timeout for cold starts (e.g., Render Free tier).
  useEffect(() => {
    if (session.status !== 'initializing' && session.status !== 'exchanging') {
      return;
    }
    const attemptId = handshakeAttemptRef.current;
    const fallbackTimer = window.setTimeout(() => {
      if (handshakeAttemptRef.current === attemptId && sessionRef.current.status !== 'ready') {
        void performJsonKeyExchangeFallback(attemptId);
      }
    }, 2_500);
    const timeoutTimer = window.setTimeout(() => {
      if (handshakeAttemptRef.current !== attemptId) return;
      fallbackAbortRef.current?.abort();
      setSession((prev) =>
        prev.status === 'ready' || prev.status === 'error'
          ? prev
          : {
              status: 'error',
              sessionId: null,
              csrfSecret: null,
              expiresAt: null,
              error: 'Connection timed out.',
            }
      );
    }, 25_000);
    return () => {
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(timeoutTimer);
    };
  }, [performJsonKeyExchangeFallback, session.status]);

  const syncTabsToDb = useCallback(async (nextTabs: BrowserTab[], nextActiveId: string) => {
    const curSession = sessionRef.current;
    const key = aesKeyRef.current;
    if (curSession.status !== 'ready' || !curSession.sessionId || !curSession.csrfSecret || !key) {
      return;
    }

    const serialized = await Promise.all(
      nextTabs.map(async (tab) => ({
        id: tab.id,
        title: tab.title,
        isActive: tab.id === nextActiveId,
        encryptedUrl: tab.currentUrl
          ? await encryptUrlWithAesGcm(key, tab.currentUrl, curSession.sessionId!)
          : '',
      }))
    );

    submitHiddenFormPost('/api/tabs/sync', STATE_BRIDGE_NAME, {
      sid: curSession.sessionId,
      csrf: curSession.csrfSecret,
      tabsJson: JSON.stringify(serialized),
    });
  }, []);

  // Central postMessage listener for crypto bridge, SQLite bridge, and isolated proxy iframes
  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') {
        return;
      }

      // 1. Same-origin internal bridges (/api/crypto/* and /api/state/*)
      if (event.origin === window.location.origin) {
        if (
          data.type === 'HORIZON_SERVER_KEY' &&
          typeof data.keyId === 'string' &&
          typeof data.serverPublicKey === 'string'
        ) {
          if (isSessionReady()) return;
          const attemptId = handshakeAttemptRef.current;
          try {
            setSession((prev) =>
              prev.status === 'ready' ? prev : { ...prev, status: 'exchanging', error: null }
            );
            const clientPair = await generateClientEcdhKeyPair();
            const aesKey = await deriveAes256GcmKey(
              clientPair.privateKey,
              data.serverPublicKey,
              data.keyId
            );
            if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
              return;
            }
            pendingAesKeyRef.current = aesKey;
            submitHiddenFormPost('/api/crypto/exchange', CRYPTO_BRIDGE_NAME, {
              keyId: data.keyId,
              clientPublicKey: clientPair.publicKeyBase64Url,
            });
          } catch (err) {
            if (handshakeAttemptRef.current !== attemptId || isSessionReady()) {
              return;
            }
            setSession({
              status: 'error',
              sessionId: null,
              csrfSecret: null,
              expiresAt: null,
              error: err instanceof Error ? err.message : 'Key exchange failed.',
            });
          }
          return;
        }

        if (
          data.type === 'HORIZON_SESSION_READY' &&
          typeof data.sessionId === 'string' &&
          typeof data.csrfSecret === 'string'
        ) {
          if (sessionRef.current.status === 'ready') return;
          if (!pendingAesKeyRef.current) return;
          fallbackAbortRef.current?.abort();
          fallbackAbortRef.current = null;
          aesKeyRef.current = pendingAesKeyRef.current;
          pendingAesKeyRef.current = null;
          setSession({
            status: 'ready',
            sessionId: data.sessionId,
            csrfSecret: data.csrfSecret,
            expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : null,
            error: null,
          });
          requestStateSync(data.sessionId);
          return;
        }

        if (data.type === 'HORIZON_SESSION_ERROR') {
          if (sessionRef.current.status === 'ready') return;
          pendingAesKeyRef.current = null;
          setSession({
            status: 'error',
            sessionId: null,
            csrfSecret: null,
            expiresAt: null,
            error: typeof data.error === 'string' ? data.error : 'Key exchange failed.',
          });
          return;
        }

        if (data.type === 'HORIZON_STATE_SYNC') {
          if (Array.isArray(data.bookmarks)) setBookmarks(data.bookmarks);
          if (Array.isArray(data.history)) setHistory(data.history);
          if (!hasRestoredTabsRef.current && Array.isArray(data.tabs) && data.tabs.length > 0) {
            hasRestoredTabsRef.current = true;
            dispatch({ type: 'RESTORE_SAVED_TABS', saved: data.tabs });
          }
          return;
        }
      }

      // 2. Sandboxed proxy iframe messages (opaque 'null' origin, verified against registered tab iframe)
      if (data.type === 'HORIZON_PROXY_PAGE_LOADED' && typeof data.tabId === 'string') {
        const expectedFrame = iframeMapRef.current.get(data.tabId);
        if (!expectedFrame || event.source !== expectedFrame.contentWindow) {
          return;
        }

        const displayUrl = typeof data.displayUrl === 'string' ? data.displayUrl : '';
        const title = typeof data.title === 'string' ? data.title : displayUrl;
        dispatch({
          type: 'PAGE_LOADED_META',
          id: data.tabId,
          title,
          displayUrl,
        });

        // Refresh SQLite history list via non-fetch bridge
        if (sessionRef.current.sessionId) {
          requestStateSync(sessionRef.current.sessionId);
        }
        return;
      }

      if (data.type === 'HORIZON_PROXY_NAV_START' && typeof data.tabId === 'string') {
        const expectedFrame = iframeMapRef.current.get(data.tabId);
        if (!expectedFrame || event.source !== expectedFrame.contentWindow) {
          return;
        }
        dispatch({ type: 'SET_EXTERNAL_TAB_STATE', id: data.tabId, isLoading: true, error: null });
        return;
      }

      if (data.type === 'HORIZON_PROXY_NAV_REQUEST' && typeof data.tabId === 'string') {
        const expectedFrame = iframeMapRef.current.get(data.tabId);
        if (!expectedFrame || event.source !== expectedFrame.contentWindow) {
          return;
        }
        if (typeof data.url === 'string' && navigateTabRef.current) {
          dispatch({ type: 'SET_EXTERNAL_TAB_STATE', id: data.tabId, isLoading: true, error: null });
          void navigateTabRef.current(data.tabId, data.url, { pushHistory: true });
        }
        return;
      }

      if (data.type === 'HORIZON_PROXY_ERROR' && typeof data.tabId === 'string') {
        const expectedFrame = iframeMapRef.current.get(data.tabId);
        if (!expectedFrame || event.source !== expectedFrame.contentWindow) {
          return;
        }
        dispatch({
          type: 'SET_TAB_ERROR',
          id: data.tabId,
          error: typeof data.message === 'string' ? data.message : 'Request failed.',
        });
      }
    };

    window.addEventListener('message', handleMessage);
    triggerKeyExchange();
    return () => window.removeEventListener('message', handleMessage);
  }, [isSessionReady, requestStateSync, triggerKeyExchange]);

  const navigateTab = useCallback(
    async (
      tabId: string,
      rawUrl: string,
      options: { pushHistory?: boolean; nextHistoryIndex?: number; cacheBuster?: number } = {}
    ) => {
      const validation = normalizeAndValidateClientUrl(rawUrl);
      if (!validation.ok) {
        dispatch({ type: 'SET_TAB_ERROR', id: tabId, error: validation.reason });
        return;
      }

      const curSession = sessionRef.current;
      const aesKey = aesKeyRef.current;
      if (curSession.status !== 'ready' || !curSession.sessionId || !aesKey) {
        dispatch({
          type: 'SET_TAB_ERROR',
          id: tabId,
          error: 'No active session.',
        });
        return;
      }

      const encryptedToken = await encryptUrlWithAesGcm(
        aesKey,
        validation.normalizedUrl,
        curSession.sessionId
      );
      const proxySrc = buildGetProxyUrl(
        curSession.sessionId,
        encryptedToken,
        tabId,
        options.cacheBuster
      );

      dispatch({
        type: 'START_NAVIGATION',
        id: tabId,
        targetUrl: validation.normalizedUrl,
        proxySrc,
        proxyMode: 'html',
        pushHistory: options.pushHistory ?? true,
        nextHistoryIndex: options.nextHistoryIndex,
      });
    },
    []
  );
  navigateTabRef.current = navigateTab;

  const activeTab =
    tabsState.tabs.find((t) => t.id === tabsState.activeTabId) || tabsState.tabs[0];

  const canGoBack = activeTab ? activeTab.historyIndex > 0 : false;
  const canGoForward = activeTab
    ? activeTab.historyIndex >= 0 && activeTab.historyIndex < activeTab.historyStack.length - 1
    : false;

  const goBack = useCallback(async () => {
    if (!activeTab || activeTab.historyIndex <= 0) return;
    const targetIdx = activeTab.historyIndex - 1;
    const targetUrl = activeTab.historyStack[targetIdx];
    await navigateTab(activeTab.id, targetUrl, {
      pushHistory: false,
      nextHistoryIndex: targetIdx,
    });
  }, [activeTab, navigateTab]);

  const goForward = useCallback(async () => {
    if (
      !activeTab ||
      activeTab.historyIndex < 0 ||
      activeTab.historyIndex >= activeTab.historyStack.length - 1
    ) {
      return;
    }
    const targetIdx = activeTab.historyIndex + 1;
    const targetUrl = activeTab.historyStack[targetIdx];
    await navigateTab(activeTab.id, targetUrl, {
      pushHistory: false,
      nextHistoryIndex: targetIdx,
    });
  }, [activeTab, navigateTab]);

  const reloadActiveTab = useCallback(async () => {
    if (!activeTab || !activeTab.currentUrl) return;
    await navigateTab(activeTab.id, activeTab.currentUrl, {
      pushHistory: false,
      cacheBuster: Date.now(),
    });
  }, [activeTab, navigateTab]);

  const createNewTab = useCallback(
    (initialUrl?: string) => {
      const id = generateTabId();
      dispatch({ type: 'CREATE_TAB', id, initialUrl });
      if (initialUrl) {
        void navigateTab(id, initialUrl, { pushHistory: true });
      }
    },
    [navigateTab]
  );

  const closeTab = useCallback(
    (id: string) => {
      const fallbackId = generateTabId();
      dispatch({ type: 'CLOSE_TAB', id, fallbackId });
      const remaining = tabsState.tabs.filter((t) => t.id !== id);
      const nextTabs = remaining.length > 0 ? remaining : [createEmptyTab(fallbackId)];
      void syncTabsToDb(nextTabs, nextTabs[0].id);
    },
    [syncTabsToDb, tabsState.tabs]
  );

  const selectTab = useCallback(
    (id: string) => {
      dispatch({ type: 'SELECT_TAB', id });
      const target = tabsState.tabs.find((t) => t.id === id);
      if (target && target.currentUrl && !target.proxySrc && sessionRef.current.status === 'ready') {
        void navigateTab(id, target.currentUrl, { pushHistory: false });
      }
    },
    [navigateTab, tabsState.tabs]
  );

  const setActiveUrlInput = useCallback(
    (value: string) => {
      if (!activeTab) return;
      dispatch({ type: 'SET_URL_INPUT', id: activeTab.id, value });
    },
    [activeTab]
  );

  const addBookmarkForActiveTab = useCallback(async () => {
    if (!activeTab || !activeTab.currentUrl) return;
    const curSession = sessionRef.current;
    const key = aesKeyRef.current;
    if (curSession.status !== 'ready' || !curSession.sessionId || !curSession.csrfSecret || !key) {
      return;
    }

    const encryptedUrl = await encryptUrlWithAesGcm(
      key,
      activeTab.currentUrl,
      curSession.sessionId
    );

    submitHiddenFormPost('/api/bookmarks/add', STATE_BRIDGE_NAME, {
      sid: curSession.sessionId,
      csrf: curSession.csrfSecret,
      encryptedUrl,
      title: activeTab.title || activeTab.currentUrl,
    });
  }, [activeTab]);

  const deleteBookmark = useCallback((id: number) => {
    const curSession = sessionRef.current;
    if (!curSession.sessionId || !curSession.csrfSecret) return;
    submitHiddenFormPost('/api/bookmarks/delete', STATE_BRIDGE_NAME, {
      sid: curSession.sessionId,
      csrf: curSession.csrfSecret,
      id: String(id),
    });
  }, []);

  const deleteHistoryEntry = useCallback((id: number) => {
    const curSession = sessionRef.current;
    if (!curSession.sessionId || !curSession.csrfSecret) return;
    submitHiddenFormPost('/api/history/delete', STATE_BRIDGE_NAME, {
      sid: curSession.sessionId,
      csrf: curSession.csrfSecret,
      id: String(id),
    });
  }, []);

  const clearAllHistory = useCallback(() => {
    const curSession = sessionRef.current;
    if (!curSession.sessionId || !curSession.csrfSecret) return;
    submitHiddenFormPost('/api/history/clear', STATE_BRIDGE_NAME, {
      sid: curSession.sessionId,
      csrf: curSession.csrfSecret,
    });
  }, []);

  const persistCurrentTabs = useCallback(() => {
    void syncTabsToDb(tabsState.tabs, tabsState.activeTabId);
  }, [syncTabsToDb, tabsState.activeTabId, tabsState.tabs]);

  const applyExternalNavigation = useCallback(
    (
      tabId: string,
      targetUrl: string,
      proxySrc: string,
      proxyMode: ProxyMode,
      options: { pushHistory?: boolean; nextHistoryIndex?: number } = {}
    ) => {
      dispatch({
        type: 'START_NAVIGATION',
        id: tabId,
        targetUrl,
        proxySrc,
        proxyMode,
        pushHistory: options.pushHistory ?? true,
        nextHistoryIndex: options.nextHistoryIndex,
      });
    },
    []
  );

  const applyExternalPageLoaded = useCallback(
    (tabId: string, title: string, displayUrl: string) => {
      dispatch({ type: 'PAGE_LOADED_META', id: tabId, title, displayUrl });
    },
    []
  );

  const applyExternalUrlUpdate = useCallback((tabId: string, displayUrl: string) => {
    dispatch({ type: 'SET_TAB_URL_DISPLAY', id: tabId, displayUrl });
  }, []);

  const applyExternalTabError = useCallback((tabId: string, error: string) => {
    dispatch({ type: 'SET_TAB_ERROR', id: tabId, error });
  }, []);

  const applyExternalTabState = useCallback(
    (
      tabId: string,
      patch: {
        title?: string;
        displayUrl?: string;
        isLoading?: boolean;
        error?: string | null;
        pushHistory?: boolean;
      }
    ) => {
      dispatch({ type: 'SET_EXTERNAL_TAB_STATE', id: tabId, ...patch });
    },
    []
  );

  const clearTabLoading = useCallback((tabId: string) => {
    dispatch({ type: 'CLEAR_TAB_LOADING', id: tabId });
  }, []);

  const clearTabError = useCallback((tabId: string) => {
    dispatch({ type: 'CLEAR_TAB_ERROR', id: tabId });
  }, []);

  const resetTabHome = useCallback((tabId: string) => {
    dispatch({ type: 'RESET_TAB_HOME', id: tabId });
  }, []);

  const encryptPayload = useCallback(
    async (plaintext: string): Promise<{ sessionId: string; token: string } | null> => {
      const curSession = sessionRef.current;
      const aesKey = aesKeyRef.current;
      if (curSession.status !== 'ready' || !curSession.sessionId || !aesKey) {
        return null;
      }
      const token = await encryptUrlWithAesGcm(aesKey, plaintext, curSession.sessionId);
      return { sessionId: curSession.sessionId, token };
    },
    []
  );

  return {
    tabs: tabsState.tabs,
    activeTab,
    session,
    bookmarks,
    history,
    canGoBack,
    canGoForward,
    cryptoBootstrapSrc,
    stateSyncSrc,
    registerTabIframe,
    isSourceForTab,
    triggerKeyExchange,
    encryptPayload,
    navigateTab,
    applyExternalNavigation,
    applyExternalPageLoaded,
    applyExternalUrlUpdate,
    applyExternalTabError,
    applyExternalTabState,
    clearTabLoading,
    clearTabError,
    resetTabHome,
    goBack,
    goForward,
    reloadActiveTab,
    createNewTab,
    closeTab,
    selectTab,
    setActiveUrlInput,
    addBookmarkForActiveTab,
    deleteBookmark,
    deleteHistoryEntry,
    clearAllHistory,
    persistCurrentTabs,
  };
}
