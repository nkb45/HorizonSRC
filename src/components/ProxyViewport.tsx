import { AlertCircle, CornerDownLeft, Github, X } from 'lucide-react';
import { type FormEvent, type MutableRefObject, useEffect, useState } from 'react';
import {
  type EncryptPayloadFn,
  getHeadlessEngineLabel,
  type HeadlessEngineId,
  type HeadlessRenderMode,
  type HeadlessStatusSnapshot,
  type HeadlessTabSnapshot,
  isScreenshotSupported,
} from '../core/headlessClient';
import type { BrowserTab, ProxyMode } from '../core/types';
import {
  createInitialTypewriterState,
  getTypewriterDelayMs,
  getVisiblePromptText,
  HOME_PROMPT_SAMPLES,
  stepTypewriter,
} from '../core/typewriterPrompt';
import type { VBrowserPlusConfig, VBrowserPlusSession } from '../core/vbrowserPlusClient';
import { isSearchUrl, parseSearchUrl } from '../core/urlUtils';
import { HeadlessDomViewport } from './HeadlessDomViewport';
import { HeadlessViewport } from './HeadlessViewport';
import { HomeHelpDialog } from './HomeHelpDialog';
import { SearchResultsViewport } from './SearchResultsViewport';
import { type VBrowserPlusHandle, VBrowserPlusViewport } from './VBrowserPlusViewport';

interface ProxyViewportProps {
  tabs: BrowserTab[];
  activeTab: BrowserTab;
  mode: ProxyMode;
  isReady: boolean;
  statusMessage: string | null;
  sessionError: string | null;
  registerTabIframe: (tabId: string, el: HTMLIFrameElement | null) => void;
  onQuickNavigate: (url: string, overrideMode?: ProxyMode) => void;
  onIframeLoad?: (tabId: string) => void;
  onDismissTabError?: (tabId: string) => void;
  onDismissSessionError?: () => void;
  onRotateKey?: () => void;
  isRotatingKey?: boolean;
  onModeChange?: (mode: ProxyMode) => void;
  headlessStatus?: HeadlessStatusSnapshot | null;
  headlessSessionId?: string | null;
  headlessEngine?: HeadlessEngineId;
  onHeadlessEngineChange?: (engine: HeadlessEngineId) => void;
  headlessRenderMode?: HeadlessRenderMode;
  headlessEngineLabel?: string;
  headlessBlockMedia?: boolean;
  headlessTabMap?: Record<string, string>;
  headlessTabSessions?: Record<string, string>;
  headlessTabEngines?: Record<string, HeadlessEngineId>;
  onHeadlessStateUpdate?: (
    unifiedTabId: string,
    tab: HeadlessTabSnapshot,
    cookieCount: number,
    blockHeavyMedia: boolean
  ) => void;
  onToggleHeadlessBlockMedia?: (enabled: boolean) => void;
  onSwitchRenderMode?: (mode: HeadlessRenderMode) => void;
  onHeadlessNavStart?: (unifiedTabId: string) => void;
  onHeadlessError?: (unifiedTabId: string, message: string) => void;
  vbrowserPlusConfig?: VBrowserPlusConfig | null;
  vbrowserPlusSession?: VBrowserPlusSession | null;
  vbrowserPlusActivated?: boolean;
  vbrowserPlusCommandRef?: MutableRefObject<VBrowserPlusHandle | null>;
  onVbpMounted?: () => void;
  onVbpReady?: (cookieCount: number) => void;
  onVbpStateUpdate?: (
    tabId: string,
    patch: {
      url?: string;
      title?: string;
      isLoading?: boolean;
      pushHistory?: boolean;
      cookieCount?: number;
    }
  ) => void;
  onVbpRequestTokenRefresh?: () => void;
  onVbpCookiesCleared?: () => void;
  onVbpError?: (tabId: string | undefined, message: string) => void;
  searchReloadKeys?: Record<string, number>;
  onSearchNavigate?: (tabId: string, searchUrl: string) => void;
  onOpenSearchResult?: (tabId: string, url: string, options?: { newTab?: boolean }) => void;
  onSearchLoadingChange?: (tabId: string, isLoading: boolean) => void;
  encryptPayload?: EncryptPayloadFn;
  onGoHome?: () => void;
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
  onRotateKey,
  isRotatingKey = false,
  onModeChange,
  headlessStatus = null,
  headlessSessionId = null,
  headlessEngine = 'chromium',
  onHeadlessEngineChange,
  headlessRenderMode = 'dom',
  headlessEngineLabel = 'Chromium',
  headlessBlockMedia = true,
  headlessTabMap = {},
  headlessTabSessions = {},
  headlessTabEngines = {},
  onHeadlessStateUpdate,
  onToggleHeadlessBlockMedia,
  onSwitchRenderMode,
  onHeadlessNavStart,
  onHeadlessError,
  vbrowserPlusConfig = null,
  vbrowserPlusSession = null,
  vbrowserPlusActivated = false,
  vbrowserPlusCommandRef,
  onVbpMounted,
  onVbpReady,
  onVbpStateUpdate,
  onVbpRequestTokenRefresh,
  onVbpCookiesCleared,
  onVbpError,
  searchReloadKeys = {},
  onSearchNavigate,
  onOpenSearchResult,
  onSearchLoadingChange,
  encryptPayload,
  onGoHome,
}: ProxyViewportProps) {
  const [homeUrl, setHomeUrl] = useState('');
  const [isHomeFocused, setIsHomeFocused] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [typewriter, setTypewriter] = useState(() => createInitialTypewriterState(0));

  const isHomeScreenVisible = !activeTab.proxySrc;
  const shouldAnimatePrompt = isHomeScreenVisible && !isHomeFocused && homeUrl.length === 0;
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    if (!shouldAnimatePrompt || prefersReducedMotion) return;

    const delay = getTypewriterDelayMs(typewriter);
    const timer = window.setTimeout(() => {
      setTypewriter((prev) => stepTypewriter(prev, HOME_PROMPT_SAMPLES));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [prefersReducedMotion, shouldAnimatePrompt, typewriter]);

  useEffect(() => {
    if (!shouldAnimatePrompt) {
      setTypewriter((prev) => createInitialTypewriterState(prev.phraseIndex));
    }
  }, [shouldAnimatePrompt]);

  const animatedPromptText = prefersReducedMotion
    ? HOME_PROMPT_SAMPLES[0]
    : getVisiblePromptText(typewriter, HOME_PROMPT_SAMPLES);

  const handleHomeSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!homeUrl.trim()) return;
    onQuickNavigate(homeUrl);
    setHomeUrl('');
  };

  const homeFocusClass =
    'focus-within:border-white/48 focus-within:bg-neutral-950/46 focus-within:shadow-[0_18px_52px_rgba(0,0,0,0.48),inset_0_1px_0_rgba(255,255,255,0.32)]';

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
          <div className="relative flex w-full max-w-[468px] flex-col items-start">
            <h1 className="sr-only">Horizon Client</h1>
            <div
              className="relative aspect-[1160/147] w-[216px] overflow-hidden drop-shadow-[0_4px_22px_rgba(0,0,0,0.58)] sm:w-[279px]"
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
              className={`mt-5 flex h-[45px] w-full items-center rounded-xl border border-white/24 bg-neutral-950/38 px-3 shadow-[0_14px_44px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.22)] backdrop-blur-xl backdrop-saturate-150 transition-all ${homeFocusClass}`}
            >
              <label htmlFor="horizon-home-url-input" className="sr-only">
                Search or enter URL
              </label>
              <div className="relative flex h-full min-w-0 flex-1 items-center">
                <input
                  id="horizon-home-url-input"
                  type="text"
                  value={homeUrl}
                  onChange={(e) => setHomeUrl(e.target.value)}
                  onFocus={() => setIsHomeFocused(true)}
                  onBlur={() => setIsHomeFocused(false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (!homeUrl.trim()) return;
                      onQuickNavigate(homeUrl, 'html');
                      setHomeUrl('');
                    }
                  }}
                  placeholder={isHomeFocused ? 'Search or URL' : ''}
                  autoComplete="off"
                  spellCheck={false}
                  className="relative z-10 h-full w-full min-w-0 bg-transparent px-1 font-mono text-[12.5px] text-white placeholder:font-sans placeholder:text-white/55 focus:outline-none"
                />
                {shouldAnimatePrompt && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 right-1 left-1 flex items-center overflow-hidden font-mono text-[12.5px] whitespace-nowrap text-white/58 select-none"
                  >
                    <span>{animatedPromptText}</span>
                    <span className="typewriter-caret ml-[1px] inline-block h-[1.05em] w-[1.5px] shrink-0 bg-white/60" />
                  </span>
                )}
              </div>
              <button
                type="submit"
                disabled={!isReady && !homeUrl.trim()}
                aria-label="Search or Open URL"
                title="Go"
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-white/85 hover:bg-white/16 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 disabled:cursor-not-allowed disabled:opacity-30"
              >
                <CornerDownLeft className="h-3.5 w-3.5" />
              </button>
            </form>

            {onModeChange && (() => {
              const engineList = headlessStatus?.engines ?? [
                { id: 'chromium' as const, label: 'Chromium', available: true, running: false, unavailableReason: null },
                { id: 'obscura' as const, label: 'Obscura', available: true, running: false, unavailableReason: null },
                { id: 'lightpanda' as const, label: 'Lightpanda', available: true, running: false, unavailableReason: null },
              ];
              const selectedEngInfo = headlessStatus?.engines.find((e) => e.id === headlessEngine);
              const screenshotUnsupported =
                selectedEngInfo?.capabilities
                  ? !selectedEngInfo.capabilities.screenshot
                  : selectedEngInfo?.renderModes?.screenshot
                    ? !selectedEngInfo.renderModes.screenshot.available
                    : headlessEngine === 'lightpanda';

              return (
                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 pl-0.5 text-[10px]">
                  <div role="group" aria-label="Home proxy mode" className="flex items-center gap-2">
                    {(['browser', 'browser_plus', 'headless', 'html'] as const).map((m) => {
                      const active = mode === m;
                      const label =
                        m === 'browser'
                          ? 'HrzEngine'
                          : m === 'browser_plus'
                            ? 'HrzScram'
                            : m === 'headless'
                              ? 'Headless'
                              : 'HTML';
                      const vbpDisabledNotice =
                        m === 'browser_plus' &&
                        vbrowserPlusConfig &&
                        !vbrowserPlusConfig.available &&
                        vbrowserPlusConfig.unavailableReason
                          ? vbrowserPlusConfig.unavailableReason
                          : undefined;
                      return (
                        <button
                          key={m}
                          type="button"
                          aria-pressed={active}
                          title={vbpDisabledNotice || label}
                          onClick={() => onModeChange(m)}
                          className={`cursor-pointer bg-transparent p-0 text-[10px] [text-shadow:0_1px_6px_rgba(0,0,0,0.92)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 ${
                            active
                              ? 'font-medium text-white underline decoration-white/70 underline-offset-4'
                              : 'text-white/62 hover:text-white/95'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>

                  {mode === 'headless' && onHeadlessEngineChange && (
                    <>
                      <span aria-hidden="true" className="text-white/38 [text-shadow:0_1px_4px_rgba(0,0,0,0.9)] select-none">
                        /
                      </span>
                      <div role="group" aria-label="Home headless engine" className="flex items-center gap-2.5">
                        {engineList.map((eng) => {
                          const active = eng.id === headlessEngine;
                          return (
                            <button
                              key={eng.id}
                              type="button"
                              aria-pressed={active}
                              disabled={!eng.available}
                              title={
                                !eng.available && eng.unavailableReason
                                  ? eng.unavailableReason
                                  : eng.running
                                    ? `${eng.label} (Running)`
                                    : eng.label
                              }
                              onClick={() => onHeadlessEngineChange(eng.id)}
                              className={`cursor-pointer bg-transparent p-0 text-[10px] [text-shadow:0_1px_6px_rgba(0,0,0,0.92)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 disabled:cursor-not-allowed disabled:opacity-45 ${
                                active
                                  ? 'font-medium text-white underline decoration-white/70 underline-offset-4'
                                  : 'text-white/62 hover:text-white/95'
                              }`}
                            >
                              {eng.label}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}

                  {mode === 'headless' && onSwitchRenderMode && (
                    <>
                      <span aria-hidden="true" className="text-white/38 [text-shadow:0_1px_4px_rgba(0,0,0,0.9)] select-none">
                        /
                      </span>
                      <div role="group" aria-label="Home headless display" className="flex items-center gap-2.5">
                        {(['dom', 'screenshot'] as const).map((rm) => {
                          const active = headlessRenderMode === rm;
                          const disabled = rm === 'screenshot' && screenshotUnsupported;
                          const label = rm === 'dom' ? 'DOM' : 'Screenshot';
                          return (
                            <button
                              key={rm}
                              type="button"
                              aria-pressed={active}
                              disabled={disabled}
                              title={
                                disabled
                                  ? `Screenshot is unavailable on ${getHeadlessEngineLabel(headlessEngine)}`
                                  : rm === 'dom'
                                    ? 'DOM Rendering'
                                    : 'Screenshot'
                              }
                              onClick={() => onSwitchRenderMode(rm)}
                              className={`cursor-pointer bg-transparent p-0 text-[10px] [text-shadow:0_1px_6px_rgba(0,0,0,0.92)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 disabled:cursor-not-allowed disabled:opacity-45 ${
                                active
                                  ? 'font-medium text-white underline decoration-white/70 underline-offset-4'
                                  : 'text-white/62 hover:text-white/95'
                              }`}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
              );
            })()}

            {statusMessage && (
              <p
                role="status"
                aria-live="polite"
                className="pointer-events-none absolute top-full left-0 mt-3 w-full pl-0.5 text-[11px] tracking-[0.02em] text-white/85 drop-shadow-[0_1px_8px_rgba(0,0,0,0.7)]"
              >
                {statusMessage}
              </p>
            )}
          </div>

          <div className="absolute top-3.5 right-5 flex items-center gap-2.5 sm:top-5 sm:right-8">
            <a
              href="https://github.com/nkb45"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub (nkb45)"
              title="GitHub (nkb45)"
              className="flex h-6 w-6 items-center justify-center rounded-md text-white/65 drop-shadow-[0_1px_8px_rgba(0,0,0,0.75)] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
            >
              <Github className="h-[15px] w-[15px]" aria-hidden="true" />
            </a>
            <a
              href="https://discord.com/users/930776916317855774"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Discord"
              title="Discord"
              className="flex h-6 w-6 items-center justify-center rounded-md text-white/65 drop-shadow-[0_1px_8px_rgba(0,0,0,0.75)] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
            >
              <svg
                viewBox="0 0 24 24"
                fill="currentColor"
                className="h-[16px] w-[16px]"
                aria-hidden="true"
              >
                <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" />
              </svg>
            </a>
          </div>

          <div className="absolute right-5 bottom-4.5 flex items-center gap-3.5 sm:right-8 sm:bottom-5.5">
            {onRotateKey && (
              <button
                type="button"
                onClick={onRotateKey}
                disabled={isRotatingKey}
                aria-label="Rotate encryption keys"
                title="Rotate encryption keys (HrzEngine & HTML)"
                className="cursor-pointer bg-transparent p-0 text-[10px] font-medium tracking-[0.01em] text-white/65 [text-shadow:0_1px_8px_rgba(0,0,0,0.92)] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 disabled:cursor-wait disabled:opacity-45"
              >
                {isRotatingKey ? 'Rotating...' : 'Rotate key'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsHelpOpen(true)}
              aria-label="Help"
              title="Help (JA / EN)"
              className="cursor-pointer bg-transparent p-0 text-[10px] font-medium tracking-[0.01em] text-white/65 [text-shadow:0_1px_8px_rgba(0,0,0,0.92)] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
            >
              Help
            </button>
          </div>

          <HomeHelpDialog open={isHelpOpen} onClose={() => setIsHelpOpen(false)} />
        </div>
      ) : null}

      {tabs.map((tab) => {
        const isActive = tab.id === activeTab.id;
        if (!tab.proxySrc) return null;

        if (tab.proxySrc === 'search' || isSearchUrl(tab.currentUrl)) {
          const parsedSearch = parseSearchUrl(tab.currentUrl);
          if (!parsedSearch) return null;
          return (
            <SearchResultsViewport
              key={`search-${tab.id}`}
              parsedSearch={parsedSearch}
              mode={mode}
              isActive={isActive}
              reloadKey={searchReloadKeys[tab.id] ?? 0}
              onSearchNavigate={(searchUrl) => onSearchNavigate?.(tab.id, searchUrl)}
              onOpenUrl={(url, opts) => onOpenSearchResult?.(tab.id, url, opts)}
              onLoadingChange={(loading) => onSearchLoadingChange?.(tab.id, loading)}
              encryptPayload={encryptPayload}
              isProxyReady={isReady}
              onGoHome={onGoHome}
            />
          );
        }

        if (tab.proxyMode === 'headless') {
          const htabId = headlessTabMap[tab.id];
          const tabSessionId = headlessTabSessions[tab.id] ?? headlessSessionId;
          if (!tabSessionId || !htabId) return null;
          const tabEngine = headlessTabEngines[tab.id];
          const label = tabEngine ? getHeadlessEngineLabel(tabEngine) : headlessEngineLabel;
          const canScreenshot = tabEngine
            ? isScreenshotSupported(headlessStatus, tabEngine)
            : headlessEngineLabel !== 'Lightpanda';

          if (headlessRenderMode === 'dom' || !canScreenshot) {
            return (
              <HeadlessDomViewport
                key={`hl-dom-${tab.id}-${htabId}`}
                sessionId={tabSessionId}
                htabId={htabId}
                engineLabel={label}
                isActive={isActive}
                isLoading={tab.isLoading}
                blockHeavyMedia={headlessBlockMedia}
                canSwitchToScreenshot={canScreenshot}
                onStateUpdate={(snap, cookieCount, nextBlock) =>
                  onHeadlessStateUpdate?.(tab.id, snap, cookieCount, nextBlock)
                }
                onToggleBlockMedia={(enabled) => onToggleHeadlessBlockMedia?.(enabled)}
                onSwitchRenderMode={canScreenshot ? onSwitchRenderMode : undefined}
                onNavStart={() => onHeadlessNavStart?.(tab.id)}
                onError={(msg) => onHeadlessError?.(tab.id, msg)}
              />
            );
          }

          return (
            <HeadlessViewport
              key={`hl-${tab.id}-${htabId}`}
              sessionId={tabSessionId}
              htabId={htabId}
              isActive={isActive}
              isLoading={tab.isLoading}
              blockHeavyMedia={headlessBlockMedia}
              onStateUpdate={(snap, cookieCount, nextBlock) =>
                onHeadlessStateUpdate?.(tab.id, snap, cookieCount, nextBlock)
              }
              onToggleBlockMedia={(enabled) => onToggleHeadlessBlockMedia?.(enabled)}
              onError={(msg) => onHeadlessError?.(tab.id, msg)}
            />
          );
        }

        if (tab.proxyMode === 'browser_plus') {
          return null;
        }

        return (
          <iframe
            key={tab.id}
            ref={(el) => registerTabIframe(tab.id, el)}
            src={tab.proxySrc}
            title={`Proxied content: ${tab.title}`}
            // Privilege separation: omit allow-same-origin and allow-top-navigation
            sandbox="allow-forms allow-scripts allow-downloads"
            referrerPolicy="no-referrer"
            onLoad={onIframeLoad ? () => onIframeLoad(tab.id) : undefined}
            className={`h-full w-full flex-1 border-0 bg-white ${isActive ? 'block' : 'hidden'}`}
          />
        );
      })}

      {vbrowserPlusActivated &&
        vbrowserPlusSession &&
        vbrowserPlusCommandRef &&
        onVbpStateUpdate &&
        onVbpRequestTokenRefresh &&
        onVbpError && (
          <VBrowserPlusViewport
            isVisible={
              !isHomeScreenVisible &&
              activeTab.proxySrc !== 'search' &&
              activeTab.proxyMode === 'browser_plus'
            }
            activeTabId={activeTab.id}
            proxyOrigin={vbrowserPlusSession.proxyOrigin}
            frameToken={vbrowserPlusSession.frameToken}
            wispUrl={vbrowserPlusSession.wispUrl}
            tokenExpiresAt={vbrowserPlusSession.expiresAt}
            commandRef={vbrowserPlusCommandRef}
            onMounted={onVbpMounted}
            onReady={onVbpReady}
            onStateUpdate={onVbpStateUpdate}
            onRequestTokenRefresh={onVbpRequestTokenRefresh}
            onCookiesCleared={onVbpCookiesCleared}
            onError={onVbpError}
          />
        )}
    </main>
  );
}
