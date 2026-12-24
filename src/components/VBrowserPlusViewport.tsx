import { type MutableRefObject, useCallback, useEffect, useRef } from 'react';

export interface VBrowserPlusHandle {
  navigate: (tabId: string, url: string) => void;
  selectTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  back: (tabId: string, fallbackUrl?: string) => void;
  forward: (tabId: string, fallbackUrl?: string) => void;
  reload: (tabId: string, fallbackUrl?: string) => void;
  clearCookies: () => void;
  refreshToken: (nextWispUrl: string, nextExpiresAt: number) => void;
}

interface VBrowserPlusViewportProps {
  isVisible: boolean;
  activeTabId: string;
  proxyOrigin: string;
  frameToken: string;
  wispUrl: string;
  tokenExpiresAt: number | null;
  commandRef: MutableRefObject<VBrowserPlusHandle | null>;
  onMounted?: () => void;
  onReady?: (cookieCount: number) => void;
  onStateUpdate: (
    tabId: string,
    patch: {
      url?: string;
      title?: string;
      isLoading?: boolean;
      pushHistory?: boolean;
      cookieCount?: number;
    }
  ) => void;
  onRequestTokenRefresh: () => void;
  onCookiesCleared?: () => void;
  onError: (tabId: string | undefined, message: string) => void;
}

export function VBrowserPlusViewport({
  isVisible,
  activeTabId,
  proxyOrigin,
  frameToken,
  wispUrl,
  tokenExpiresAt,
  commandRef,
  onMounted,
  onReady,
  onStateUpdate,
  onRequestTokenRefresh,
  onCookiesCleared,
  onError,
}: VBrowserPlusViewportProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hostBootedRef = useRef(false);
  const pendingQueueRef = useRef<Array<Record<string, unknown>>>([]);
  const wispUrlRef = useRef(wispUrl);
  wispUrlRef.current = wispUrl;
  const expiresAtRef = useRef(tokenExpiresAt);
  expiresAtRef.current = tokenExpiresAt;

  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onStateUpdateRef = useRef(onStateUpdate);
  onStateUpdateRef.current = onStateUpdate;
  const onRequestTokenRefreshRef = useRef(onRequestTokenRefresh);
  onRequestTokenRefreshRef.current = onRequestTokenRefresh;
  const onCookiesClearedRef = useRef(onCookiesCleared);
  onCookiesClearedRef.current = onCookiesCleared;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const postToProxyHost = useCallback(
    (payload: Record<string, unknown>) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || !hostBootedRef.current) {
        pendingQueueRef.current.push(payload);
        return;
      }
      win.postMessage(payload, proxyOrigin);
    },
    [proxyOrigin]
  );

  useEffect(() => {
    commandRef.current = {
      navigate: (tabId: string, url: string) => {
        postToProxyHost({
          type: 'VBP_NAVIGATE',
          tabId,
          url,
          wispUrl: wispUrlRef.current,
          expiresAt: expiresAtRef.current,
        });
      },
      selectTab: (tabId: string) => {
        postToProxyHost({ type: 'VBP_SELECT_TAB', tabId });
      },
      closeTab: (tabId: string) => {
        postToProxyHost({ type: 'VBP_CLOSE_TAB', tabId });
      },
      back: (tabId: string, fallbackUrl?: string) => {
        postToProxyHost({ type: 'VBP_BACK', tabId, fallbackUrl });
      },
      forward: (tabId: string, fallbackUrl?: string) => {
        postToProxyHost({ type: 'VBP_FORWARD', tabId, fallbackUrl });
      },
      reload: (tabId: string, fallbackUrl?: string) => {
        postToProxyHost({ type: 'VBP_RELOAD', tabId, fallbackUrl });
      },
      clearCookies: () => {
        postToProxyHost({ type: 'VBP_CLEAR_COOKIES' });
      },
      refreshToken: (nextWispUrl: string, nextExpiresAt: number) => {
        postToProxyHost({
          type: 'VBP_REFRESH_TOKEN',
          wispUrl: nextWispUrl,
          expiresAt: nextExpiresAt,
        });
      },
    };
    onMounted?.();
    return () => {
      commandRef.current = null;
    };
  }, [commandRef, onMounted, postToProxyHost]);

  useEffect(() => {
    postToProxyHost({ type: 'VBP_SELECT_TAB', tabId: activeTabId });
  }, [activeTabId, postToProxyHost]);

  useEffect(() => {
    const bootWatchdog = window.setTimeout(() => {
      if (!hostBootedRef.current) {
        onErrorRef.current(
          undefined,
          `VBrowser+ proxy origin (${proxyOrigin}) did not respond. Verify SCRAMJET_PROXY_ORIGIN or open locally on http://localhost:3000.`
        );
      }
    }, 12_000);

    const handleMessage = (event: MessageEvent) => {
      // Strictly verify both exact separate proxy origin and exact child iframe window
      if (event.origin !== proxyOrigin) return;
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;

      const data = event.data;
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

      if (data.type === 'VBP_HOST_BOOTED') {
        window.clearTimeout(bootWatchdog);
        hostBootedRef.current = true;
        frameWin.postMessage(
          {
            type: 'VBP_INIT',
            wispUrl: wispUrlRef.current,
            expiresAt: expiresAtRef.current,
          },
          proxyOrigin
        );
        const queued = pendingQueueRef.current.splice(0, pendingQueueRef.current.length);
        for (const msg of queued) {
          frameWin.postMessage(
            msg.type === 'VBP_NAVIGATE'
              ? { ...msg, wispUrl: wispUrlRef.current, expiresAt: expiresAtRef.current }
              : msg,
            proxyOrigin
          );
        }
        return;
      }

      if (data.type === 'VBP_READY') {
        const count = typeof data.cookieCount === 'number' ? data.cookieCount : 0;
        onReadyRef.current?.(count);
        return;
      }

      if (data.type === 'VBP_STATE' && typeof data.tabId === 'string') {
        onStateUpdateRef.current(data.tabId, {
          url: typeof data.url === 'string' ? data.url : undefined,
          title: typeof data.title === 'string' ? data.title : undefined,
          isLoading: typeof data.isLoading === 'boolean' ? data.isLoading : false,
          pushHistory: typeof data.pushHistory === 'boolean' ? data.pushHistory : false,
          cookieCount: typeof data.cookieCount === 'number' ? data.cookieCount : undefined,
        });
        return;
      }

      if (data.type === 'VBP_LOADING' && typeof data.tabId === 'string') {
        onStateUpdateRef.current(data.tabId, {
          isLoading: Boolean(data.isLoading),
        });
        return;
      }

      if (data.type === 'VBP_REQUEST_TOKEN') {
        onRequestTokenRefreshRef.current();
        return;
      }

      if (data.type === 'VBP_COOKIES_CLEARED') {
        onCookiesClearedRef.current?.();
        return;
      }

      if (data.type === 'VBP_ERROR') {
        const tabId = typeof data.tabId === 'string' ? data.tabId : undefined;
        const message =
          typeof data.message === 'string' ? data.message : 'VBrowser+ request failed.';
        onErrorRef.current(tabId, message);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.clearTimeout(bootWatchdog);
      window.removeEventListener('message', handleMessage);
    };
  }, [proxyOrigin]);

  // Pin the initial encrypted frameToken per proxyOrigin so routine Wisp token refreshes never reload the iframe
  const initialCtxRef = useRef<{ origin: string; token: string } | null>(null);
  if (!initialCtxRef.current || initialCtxRef.current.origin !== proxyOrigin) {
    initialCtxRef.current = { origin: proxyOrigin, token: frameToken };
  }
  const frameSrc = `${proxyOrigin}/vbrowser-plus/frame?ctx=${encodeURIComponent(
    initialCtxRef.current.token
  )}`;

  return (
    <iframe
      ref={iframeRef}
      src={frameSrc}
      title="VBrowser+ Isolated Proxy Viewport"
      referrerPolicy="no-referrer"
      className={`h-full w-full flex-1 border-0 bg-neutral-950 ${isVisible ? 'block' : 'hidden'}`}
    />
  );
}
