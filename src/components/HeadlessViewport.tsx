import { Activity, Camera, Film, Loader2, X } from 'lucide-react';
import {
  type CompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  buildHeadlessWsUrl,
  getHeadlessScreenshotUrl,
  type HeadlessDiagnosticEntry,
  type HeadlessServerEvent,
  type HeadlessTabSnapshot,
} from '../core/headlessClient';

interface HeadlessViewportProps {
  sessionId: string;
  htabId: string;
  isActive: boolean;
  isLoading: boolean;
  blockHeavyMedia: boolean;
  onStateUpdate: (
    tab: HeadlessTabSnapshot,
    cookieCount: number,
    blockHeavyMedia: boolean
  ) => void;
  onToggleBlockMedia: (enabled: boolean) => void;
  onError: (message: string) => void;
}

const FORWARD_SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
]);

function mapMouseButton(button: number): 'left' | 'right' | 'middle' {
  if (button === 2) return 'right';
  if (button === 1) return 'middle';
  return 'left';
}

export function HeadlessViewport({
  sessionId,
  htabId,
  isActive,
  isLoading,
  blockHeavyMedia,
  onStateUpdate,
  onToggleBlockMedia,
  onError,
}: HeadlessViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const lastMoveSentRef = useRef<number>(0);
  const isComposingRef = useRef<boolean>(false);
  const wheelPendingRef = useRef<{ dx: number; dy: number; x: number; y: number } | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const remoteViewportRef = useRef<{ width: number; height: number }>({
    width: 1280,
    height: 760,
  });

  const [frameSrc, setFrameSrc] = useState<string>('');
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<HeadlessDiagnosticEntry[]>([]);
  const [diagOpen, setDiagOpen] = useState<boolean>(false);

  const onStateUpdateRef = useRef(onStateUpdate);
  onStateUpdateRef.current = onStateUpdate;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const sendCommand = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }, []);

  const refreshSnapshotFallback = useCallback(() => {
    const url = getHeadlessScreenshotUrl(sessionId, htabId);
    setFrameSrc(url);
  }, [htabId, sessionId]);

  // Connect live WebSocket frame & input channel only when this tab is active
  useEffect(() => {
    if (!isActive || !sessionId || !htabId) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let fallbackTimer: number | null = null;
    let receivedFrame = false;

    const connect = () => {
      if (cancelled) return;
      const ws = new WebSocket(buildHeadlessWsUrl(sessionId, htabId));
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        setWsConnected(true);
        // Sync remote viewport size immediately to container
        const rect = containerRef.current?.getBoundingClientRect();
        if (rect && rect.width >= 360 && rect.height >= 320) {
          const w = Math.min(1600, Math.round(rect.width));
          const h = Math.min(1000, Math.round(rect.height));
          remoteViewportRef.current = { width: w, height: h };
          ws.send(JSON.stringify({ type: 'resize', width: w, height: h }));
        }
      };

      ws.onmessage = (event) => {
        if (cancelled || typeof event.data !== 'string') return;
        let msg: HeadlessServerEvent;
        try {
          msg = JSON.parse(event.data) as HeadlessServerEvent;
        } catch {
          return;
        }

        if (msg.type === 'frame') {
          receivedFrame = true;
          remoteViewportRef.current = {
            width: msg.width || remoteViewportRef.current.width,
            height: msg.height || remoteViewportRef.current.height,
          };
          setFrameSrc(`data:image/jpeg;base64,${msg.data}`);
          return;
        }

        if (msg.type === 'state') {
          if (msg.tab.viewport) {
            remoteViewportRef.current = msg.tab.viewport;
          }
          onStateUpdateRef.current(msg.tab, msg.cookieCount, msg.blockHeavyMedia);
          return;
        }

        if (msg.type === 'diagnostic') {
          setDiagnostics((prev) => [...prev.slice(-29), msg.entry]);
          return;
        }

        if (msg.type === 'error') {
          onErrorRef.current(msg.message);
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        setWsConnected(false);
        if (!cancelled) {
          reconnectTimer = window.setTimeout(connect, 1800);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    // If no WS frame arrives quickly (e.g. proxy restricts WS), grab an HTTP screenshot fallback
    fallbackTimer = window.setTimeout(() => {
      if (!cancelled && !receivedFrame) {
        refreshSnapshotFallback();
      }
    }, 1800);

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      if (wsRef.current) {
        const current = wsRef.current;
        wsRef.current = null;
        current.close();
      }
    };
  }, [htabId, isActive, refreshSnapshotFallback, sessionId]);

  // Keep Chromium viewport synced to container size (debounced)
  useEffect(() => {
    if (!isActive || !containerRef.current) return;
    const el = containerRef.current;
    let timer: number | null = null;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.min(1600, Math.max(360, Math.round(entry.contentRect.width)));
      const h = Math.min(1000, Math.max(320, Math.round(entry.contentRect.height)));
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (
          w !== remoteViewportRef.current.width ||
          h !== remoteViewportRef.current.height
        ) {
          sendCommand({ type: 'resize', width: w, height: h });
        }
      }, 280);
    });

    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [isActive, sendCommand]);

  // Cleanup pending wheel RAF on unmount
  useEffect(() => {
    return () => {
      if (wheelRafRef.current !== null) {
        window.cancelAnimationFrame(wheelRafRef.current);
      }
    };
  }, []);

  const toRemoteCoords = useCallback((clientX: number, clientY: number) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const relX = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const relY = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    return {
      x: Math.round(relX * remoteViewportRef.current.width),
      y: Math.round(relY * remoteViewportRef.current.height),
    };
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    inputRef.current?.focus({ preventScroll: true });
    const pt = toRemoteCoords(e.clientX, e.clientY);
    if (!pt) return;
    sendCommand({
      type: 'mouseDown',
      x: pt.x,
      y: pt.y,
      button: mapMouseButton(e.button),
      clickCount: e.detail >= 2 ? 2 : 1,
    });
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pt = toRemoteCoords(e.clientX, e.clientY);
    if (!pt) return;
    sendCommand({
      type: 'mouseUp',
      x: pt.x,
      y: pt.y,
      button: mapMouseButton(e.button),
      clickCount: e.detail >= 2 ? 2 : 1,
    });
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const now = performance.now();
    if (now - lastMoveSentRef.current < 36) return;
    const pt = toRemoteCoords(e.clientX, e.clientY);
    if (!pt) return;
    lastMoveSentRef.current = now;
    sendCommand({ type: 'mouseMove', x: pt.x, y: pt.y });
  };

  const handleWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    const pt = toRemoteCoords(e.clientX, e.clientY);
    const prev = wheelPendingRef.current;
    wheelPendingRef.current = {
      dx: (prev?.dx ?? 0) + e.deltaX,
      dy: (prev?.dy ?? 0) + e.deltaY,
      x: pt?.x ?? remoteViewportRef.current.width / 2,
      y: pt?.y ?? remoteViewportRef.current.height / 2,
    };
    if (wheelRafRef.current === null) {
      wheelRafRef.current = window.requestAnimationFrame(() => {
        wheelRafRef.current = null;
        const pending = wheelPendingRef.current;
        wheelPendingRef.current = null;
        if (!pending) return;
        sendCommand({
          type: 'wheel',
          deltaX: pending.dx,
          deltaY: pending.dy,
          x: pending.x,
          y: pending.y,
        });
      });
    }
  };

  const handleCompositionStart = () => {
    isComposingRef.current = true;
  };

  const handleCompositionEnd = (e: CompositionEvent<HTMLInputElement>) => {
    isComposingRef.current = false;
    const text = e.data;
    if (text) {
      sendCommand({ type: 'insertText', text });
    }
    if (inputRef.current) inputRef.current.value = '';
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing) return;

    // Preserve global browser shortcuts (Ctrl/Cmd + L, T, W, R)
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      const lower = e.key.toLowerCase();
      if (lower === 'l' || lower === 't' || lower === 'w' || lower === 'r') {
        return;
      }
    }

    const isShortcut = (e.ctrlKey || e.metaKey) && e.key.length === 1;
    if (isShortcut) {
      e.preventDefault();
      const mod = e.metaKey ? 'Meta' : 'Control';
      sendCommand({ type: 'keyDown', key: mod });
      sendCommand({ type: 'keyDown', key: e.key });
      sendCommand({ type: 'keyUp', key: e.key });
      sendCommand({ type: 'keyUp', key: mod });
      return;
    }

    if (FORWARD_SPECIAL_KEYS.has(e.key)) {
      e.preventDefault();
      sendCommand({ type: 'keyDown', key: e.key });
      sendCommand({ type: 'keyUp', key: e.key });
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      sendCommand({ type: 'insertText', text: e.key });
    }
  };

  return (
    <div
      ref={containerRef}
      onContextMenu={(e) => e.preventDefault()}
      className={`relative flex h-full w-full flex-1 items-center justify-center overflow-hidden bg-neutral-950 select-none ${
        isActive ? 'flex' : 'hidden'
      }`}
    >
      {/* Hidden focused input to support Japanese/CJK IME composition accurately */}
      <input
        ref={inputRef}
        type="text"
        aria-label="Remote browser keyboard input"
        autoComplete="off"
        spellCheck={false}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onKeyDown={handleKeyDown}
        onChange={() => {
          if (!isComposingRef.current && inputRef.current) {
            inputRef.current.value = '';
          }
        }}
        className="pointer-events-none fixed top-0 left-0 h-px w-px opacity-0"
      />

      <div
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerMove={handlePointerMove}
        onWheel={handleWheel}
        className="flex h-full w-full cursor-default items-center justify-center overflow-hidden"
      >
        {frameSrc ? (
          <img
            ref={imgRef}
            src={frameSrc}
            alt="Headless Chromium viewport"
            draggable={false}
            className="max-h-full max-w-full object-contain shadow-2xl"
          />
        ) : (
          <div className="flex flex-col items-center gap-2 text-xs text-white/65">
            <Loader2 className="h-4 w-4 animate-spin text-white/75" aria-hidden="true" />
            <span>{isLoading ? 'Rendering page...' : 'Connecting to Chromium...'}</span>
          </div>
        )}
      </div>

      {/* Minimal monochrome corner controls */}
      <div className="absolute right-3 bottom-3 z-20 flex items-center gap-1 rounded-[4px] border border-white/[0.14] bg-neutral-950/72 p-1 shadow-[0_8px_24px_rgba(0,0,0,0.45)] backdrop-blur-xl backdrop-saturate-150">
        <button
          type="button"
          onClick={() => onToggleBlockMedia(!blockHeavyMedia)}
          title={blockHeavyMedia ? 'Media blocked (click to allow)' : 'Block heavy media to save RAM'}
          aria-pressed={blockHeavyMedia}
          className={`flex h-6 cursor-pointer items-center gap-1 rounded-[2px] px-1.5 text-[10.5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
            blockHeavyMedia
              ? 'bg-white/[0.16] text-white'
              : 'text-white/60 hover:bg-white/[0.10] hover:text-white'
          }`}
        >
          <Film className="h-3 w-3" aria-hidden="true" />
          <span className="hidden sm:inline">{blockHeavyMedia ? 'Media Off' : 'Media On'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (!sendCommand({ type: 'screenshot' })) {
              refreshSnapshotFallback();
            }
          }}
          title="Refresh snapshot"
          aria-label="Refresh snapshot"
          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-[2px] text-white/65 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
        >
          <Camera className="h-3 w-3" />
        </button>

        <button
          type="button"
          onClick={() => setDiagOpen((prev) => !prev)}
          title={wsConnected ? 'Diagnostics (live)' : 'Diagnostics (reconnecting)'}
          aria-expanded={diagOpen}
          className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-[2px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
            diagOpen
              ? 'bg-white/[0.16] text-white'
              : 'text-white/65 hover:bg-white/[0.10] hover:text-white'
          }`}
        >
          <Activity className="h-3 w-3" />
        </button>
      </div>

      {diagOpen && (
        <div
          role="dialog"
          aria-label="Headless diagnostics"
          className="absolute right-3 bottom-12 z-20 flex max-h-64 w-80 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[6px] border border-white/[0.16] bg-neutral-950/86 text-white shadow-[0_14px_42px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.14)] backdrop-blur-2xl backdrop-saturate-150"
        >
          <div className="flex items-center justify-between border-b border-white/[0.10] px-3 py-2 text-[11px] font-medium text-white/85">
            <span>
              Headless Diagnostics · {wsConnected ? 'Live' : 'Fallback'}
            </span>
            <button
              type="button"
              onClick={() => setDiagOpen(false)}
              aria-label="Close diagnostics"
              className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-[2px] text-white/55 hover:bg-white/12 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <div className="overflow-y-auto px-3 py-2 text-[11px]">
            {diagnostics.length === 0 ? (
              <p className="py-2 text-white/50">No events recorded yet.</p>
            ) : (
              <ul className="space-y-1.5">
                {diagnostics
                  .slice()
                  .reverse()
                  .map((entry) => (
                    <li
                      key={entry.id}
                      className="rounded-[3px] border border-white/[0.07] bg-white/[0.04] px-2 py-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] text-white/50">
                        <span className="font-mono uppercase">{entry.kind}</span>
                        {entry.originHost && (
                          <span className="truncate font-mono">{entry.originHost}</span>
                        )}
                      </div>
                      <p className="mt-0.5 break-words text-white/80">{entry.message}</p>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
