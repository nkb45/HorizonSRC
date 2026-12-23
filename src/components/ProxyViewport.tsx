import { AlertCircle, CornerDownLeft, Lock, X } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import type { BrowserTab, ProxyMode } from '../core/types';

interface ProxyViewportProps {
  tabs: BrowserTab[];
  activeTab: BrowserTab;
  mode: ProxyMode;
  isReady: boolean;
  statusMessage: string | null;
  sessionError: string | null;
  registerTabIframe: (tabId: string, el: HTMLIFrameElement | null) => void;
  onQuickNavigate: (url: string) => void;
  onIframeLoad?: (tabId: string) => void;
  onDismissTabError?: (tabId: string) => void;
  onDismissSessionError?: () => void;
}

const LOGO_SRC = '/assets/aistudio/1000001548-Photoroom_54767667.png';

export function ProxyViewport({
  tabs,
  activeTab,
  mode,
  isReady,
  statusMessage,
  sessionError,
  registerTabIframe,
  onQuickNavigate,
  onIframeLoad,
  onDismissTabError,
  onDismissSessionError,
}: ProxyViewportProps) {
  const [homeUrl, setHomeUrl] = useState('');

  const handleHomeSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!homeUrl.trim()) return;
    onQuickNavigate(homeUrl);
    setHomeUrl('');
  };

  const homeFocusClass =
    mode === 'browser'
      ? 'focus-within:border-cyan-300/50 focus-within:bg-neutral-950/60 focus-within:shadow-[0_14px_44px_rgba(0,0,0,0.52),inset_0_1px_0_rgba(165,243,252,0.28)]'
      : 'focus-within:border-white/42 focus-within:bg-neutral-950/58 focus-within:shadow-[0_14px_44px_rgba(0,0,0,0.52),inset_0_1px_0_rgba(255,255,255,0.28)]';

  return (
    <main className="relative flex flex-1 flex-col overflow-hidden bg-transparent">
      {(activeTab.error || sessionError) && (
        <div className="pointer-events-none absolute top-3 right-3 left-3 z-30 flex flex-col items-end gap-2 sm:left-auto">
          {activeTab.error && (
            <div
              role="alert"
              className="pointer-events-auto flex w-full max-w-sm items-start gap-2 rounded-[3px] border border-red-400/30 bg-neutral-950/80 px-3 py-2 text-xs text-red-100 shadow-[0_10px_32px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(248,113,113,0.16)] backdrop-blur-2xl backdrop-saturate-150"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300" aria-hidden="true" />
              <span className="min-w-0 flex-1 leading-relaxed">{activeTab.error}</span>
              {onDismissTabError && (
                <button
                  type="button"
                  onClick={() => onDismissTabError(activeTab.id)}
                  aria-label="Dismiss error"
                  className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/50 hover:bg-white/12 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {sessionError && (
            <div
              role="alert"
              className="pointer-events-auto flex w-full max-w-sm items-start gap-2 rounded-[3px] border border-red-400/30 bg-neutral-950/80 px-3 py-2 text-xs text-red-100 shadow-[0_10px_32px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(248,113,113,0.16)] backdrop-blur-2xl backdrop-saturate-150"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300" aria-hidden="true" />
              <span className="min-w-0 flex-1 leading-relaxed">{sessionError}</span>
              {onDismissSessionError && (
                <button
                  type="button"
                  onClick={onDismissSessionError}
                  aria-label="Dismiss error"
                  className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/50 hover:bg-white/12 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {!activeTab.proxySrc ? (
        <div className="flex flex-1 flex-col items-start justify-center px-6 pb-20 sm:px-14 md:px-20">
          <div className="flex w-full max-w-lg flex-col items-start">
            <h1 className="sr-only">Horizon Client</h1>
            <div
              className="relative aspect-[1160/147] w-[250px] overflow-hidden drop-shadow-[0_2px_14px_rgba(0,0,0,0.45)] sm:w-[320px]"
              aria-hidden="true"
            >
              <img
                src={LOGO_SRC}
                alt=""
                className="pointer-events-none absolute top-[-162.59%] left-[-36.21%] h-auto w-[172.41%] max-w-none select-none"
              />
            </div>

            <form
              onSubmit={handleHomeSubmit}
              className={`mt-6 flex h-12 w-full items-center rounded-[4px] border border-white/[0.18] bg-neutral-950/42 px-3 shadow-[0_12px_40px_rgba(0,0,0,0.48),inset_0_1px_0_rgba(255,255,255,0.22)] backdrop-blur-2xl backdrop-saturate-150 transition-all ${homeFocusClass}`}
            >
              <Lock
                className={`h-4 w-4 shrink-0 ${
                  mode === 'browser' ? 'text-cyan-300/90' : 'text-white/75'
                }`}
                aria-hidden="true"
              />
              <label htmlFor="horizon-home-url-input" className="sr-only">
                Search or enter URL
              </label>
              <input
                id="horizon-home-url-input"
                type="text"
                value={homeUrl}
                onChange={(e) => setHomeUrl(e.target.value)}
                placeholder="Search or URL"
                autoComplete="off"
                spellCheck={false}
                className="h-full min-w-0 flex-1 bg-transparent px-3 font-mono text-sm text-white placeholder:font-sans placeholder:text-white/58 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!isReady}
                aria-label="Open URL"
                title="Go"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[3px] text-white/80 hover:bg-white/15 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-30"
              >
                <CornerDownLeft className="h-4 w-4" />
              </button>
            </form>

            {statusMessage && (
              <p className="mt-4 pl-0.5 text-xs text-white/75 drop-shadow-[0_1px_6px_rgba(0,0,0,0.5)]">
                {statusMessage}
              </p>
            )}
          </div>
        </div>
      ) : null}

      {tabs.map((tab) => {
        const isActive = tab.id === activeTab.id;
        if (!tab.proxySrc) return null;
        return (
          <iframe
            key={tab.id}
            ref={(el) => registerTabIframe(tab.id, el)}
            src={tab.proxySrc}
            title={`Proxied content: ${tab.title}`}
            // Privilege separation: omit allow-same-origin and allow-top-navigation
            sandbox="allow-forms allow-scripts"
            referrerPolicy="no-referrer"
            onLoad={onIframeLoad ? () => onIframeLoad(tab.id) : undefined}
            className={`h-full w-full flex-1 border-0 bg-white ${isActive ? 'block' : 'hidden'}`}
          />
        );
      })}
    </main>
  );
}
