import {
  ArrowLeft,
  ArrowRight,
  Home,
  List,
  RotateCw,
  Star,
} from 'lucide-react';
import type { FormEvent } from 'react';
import {
  getHeadlessEngineLabel,
  type HeadlessEngineId,
  type HeadlessRenderMode,
  type HeadlessStatusSnapshot,
} from '../core/headlessClient';
import type { ProxyMode, SessionState } from '../core/types';
import type { VBrowserPlusConfig } from '../core/vbrowserPlusClient';
import type { HomeWallpaper } from '../core/wallpapers';
import { SettingsPopover } from './SettingsPopover';

interface AddressToolbarProps {
  urlInput: string;
  currentUrl: string;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  isReady: boolean;
  session: SessionState;
  mode: ProxyMode;
  isHome?: boolean;
  cookieCount: number;
  canClearCookies: boolean;
  isBookmarked?: boolean;
  canBookmark?: boolean;
  isDrawerOpen?: boolean;
  onModeChange: (mode: ProxyMode) => void;
  onUrlInputChange: (value: string) => void;
  onSubmitUrl: (rawUrl: string, overrideMode?: ProxyMode) => void;
  onToggleBookmark?: () => void;
  onToggleDrawer?: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onReload: () => void;
  onGoHome: () => void;
  onRotateKey: () => void;
  onClearCookies: () => void;
  headlessStatus?: HeadlessStatusSnapshot | null;
  headlessEngine?: HeadlessEngineId;
  onHeadlessEngineChange?: (engine: HeadlessEngineId) => void;
  headlessRenderMode?: HeadlessRenderMode;
  onHeadlessRenderModeChange?: (mode: HeadlessRenderMode) => void;
  onStopHeadlessEngine?: (engine?: HeadlessEngineId) => void;
  onSettingsOpen?: () => void;
  headlessBlockMedia?: boolean;
  onToggleHeadlessBlockMedia?: (enabled: boolean) => void;
  wallpapers?: HomeWallpaper[];
  activeWallpaperId?: string;
  onSelectWallpaper?: (id: string) => void;
  onUploadWallpaper?: (file: File) => Promise<void> | void;
  onDeleteCustomWallpaper?: (id: string) => void;
  vbrowserPlusConfig?: VBrowserPlusConfig | null;
}

const LOGO_SRC = '/assets/aistudio/1000001548-Photoroom_54767667.png';

const iconButtonClass =
  'flex h-[23px] w-[22px] sm:w-[25px] shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/65 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent';

export function AddressToolbar({
  urlInput,
  currentUrl,
  canGoBack,
  canGoForward,
  isLoading,
  isReady,
  session,
  mode,
  isHome = false,
  cookieCount,
  canClearCookies,
  isBookmarked = false,
  canBookmark = false,
  isDrawerOpen = false,
  onModeChange,
  onUrlInputChange,
  onSubmitUrl,
  onToggleBookmark,
  onToggleDrawer,
  onGoBack,
  onGoForward,
  onReload,
  onGoHome,
  onRotateKey,
  onClearCookies,
  headlessStatus,
  headlessEngine = 'chromium',
  onHeadlessEngineChange,
  headlessRenderMode = 'dom',
  onHeadlessRenderModeChange,
  onStopHeadlessEngine,
  onSettingsOpen,
  headlessBlockMedia,
  onToggleHeadlessBlockMedia,
  wallpapers,
  activeWallpaperId,
  onSelectWallpaper,
  onUploadWallpaper,
  onDeleteCustomWallpaper,
  vbrowserPlusConfig,
}: AddressToolbarProps) {
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmitUrl(urlInput);
  };

  const engineLabel = getHeadlessEngineLabel(headlessEngine);
  const sessionTitle =
    mode === 'headless'
      ? `Headless ${engineLabel} isolated session`
      : mode === 'browser_plus'
        ? 'HrzScram Scramjet separate-origin session'
        : mode === 'browser'
          ? 'HrzEngine isolated encrypted session'
          : session.status === 'ready'
            ? 'HTML encrypted session — click to rotate key'
            : session.status === 'error'
              ? session.error || 'Connection error — click to retry'
              : 'Connecting...';

  const urlBarFocusClass = 'focus-within:border-white/40 focus-within:bg-black/50';

  return (
    <header
      className={`relative flex h-8 shrink-0 items-center gap-0.5 border-b px-1 transition-colors duration-300 sm:gap-1 sm:px-2 ${
        isHome
          ? 'border-white/[0.06] bg-neutral-950/16 backdrop-blur-md backdrop-saturate-125'
          : 'border-white/[0.12] bg-neutral-950/48 shadow-[0_6px_24px_rgba(0,0,0,0.32)] backdrop-blur-2xl backdrop-saturate-150'
      }`}
    >
      <button
        type="button"
        onClick={onGoHome}
        aria-label="HorizonSRC Home"
        title="Home"
        className="flex h-[23px] shrink-0 cursor-pointer items-center rounded-[2px] px-1 transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 sm:px-1.5"
      >
        <span className="relative block aspect-[1160/147] w-[76px] overflow-hidden sm:w-[100px]">
          <img
            src={LOGO_SRC}
            alt="HorizonSRC"
            className="pointer-events-none absolute top-[-162.59%] left-[-36.21%] h-auto w-[172.41%] max-w-none select-none"
          />
        </span>
      </button>

      <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/[0.12]" aria-hidden="true" />

      <nav aria-label="Navigation" className="flex shrink-0 items-center gap-0 sm:gap-0.5">
        <button
          type="button"
          onClick={onGoBack}
          disabled={!canGoBack}
          aria-label="Back"
          title="Back"
          className={iconButtonClass}
        >
          <ArrowLeft className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={onGoForward}
          disabled={!canGoForward}
          aria-label="Forward"
          title="Forward"
          className={iconButtonClass}
        >
          <ArrowRight className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={onReload}
          disabled={!currentUrl}
          aria-label="Reload"
          title="Reload (Ctrl+R)"
          className={iconButtonClass}
        >
          <RotateCw className={`h-[11px] w-[11px] ${isLoading ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={onGoHome}
          aria-label="Home"
          title="Home"
          className={iconButtonClass}
        >
          <Home className="h-3 w-3" />
        </button>
      </nav>

      <form
        onSubmit={handleSubmit}
        className={`mx-0.5 flex h-[23px] min-w-0 flex-1 items-center rounded-[3px] border border-white/[0.14] bg-white/[0.07] px-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] transition-colors sm:mx-1 ${urlBarFocusClass}`}
      >
        {mode === 'html' && session.status === 'error' ? (
          <button
            type="button"
            onClick={onRotateKey}
            aria-label="Retry connection"
            title={sessionTitle}
            className="flex h-[18px] shrink-0 cursor-pointer items-center rounded-[2px] px-1 text-[10px] whitespace-nowrap text-red-300 hover:bg-red-500/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
          >
            <span>Retry</span>
          </button>
        ) : null}

        <label htmlFor="horizon-url-input" className="sr-only">
          URL
        </label>
        <input
          id="horizon-url-input"
          type="text"
          value={urlInput}
          onChange={(e) => onUrlInputChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!urlInput.trim()) return;
              onSubmitUrl(urlInput, 'html');
            }
          }}
          placeholder="Search or URL"
          autoComplete="off"
          spellCheck={false}
          className="h-full min-w-0 flex-1 bg-transparent px-1 font-mono text-[11px] text-white placeholder:font-sans placeholder:text-white/48 focus:outline-none"
        />

        <button
          type="button"
          disabled={!canBookmark || !onToggleBookmark}
          onClick={onToggleBookmark}
          aria-label={isBookmarked ? 'Remove bookmark' : 'Add bookmark'}
          aria-pressed={isBookmarked}
          title={isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
          className={`flex h-[18px] w-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[2px] hover:bg-white/12 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-30 ${
            isBookmarked ? 'text-amber-300 hover:text-amber-200' : 'text-white/60 hover:text-white'
          }`}
        >
          <Star className={`h-[11px] w-[11px] ${isBookmarked ? 'fill-current' : ''}`} />
        </button>
      </form>

      {onToggleDrawer && (
        <button
          type="button"
          onClick={onToggleDrawer}
          aria-expanded={isDrawerOpen}
          aria-label="Bookmarks and history"
          title="Bookmarks & history"
          className={`relative flex h-[23px] w-[22px] sm:w-[25px] shrink-0 cursor-pointer items-center justify-center rounded-[2px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
            isDrawerOpen
              ? 'bg-white/[0.16] text-white'
              : 'text-white/70 hover:bg-white/[0.10] hover:text-white'
          }`}
        >
          <List className="h-3 w-3" />
        </button>
      )}

      <SettingsPopover
        mode={mode}
        onModeChange={onModeChange}
        cookieCount={cookieCount}
        canClearCookies={canClearCookies}
        onClearCookies={onClearCookies}
        headlessStatus={headlessStatus}
        headlessEngine={headlessEngine}
        onHeadlessEngineChange={onHeadlessEngineChange}
        headlessRenderMode={headlessRenderMode}
        onHeadlessRenderModeChange={onHeadlessRenderModeChange}
        onStopHeadlessEngine={onStopHeadlessEngine}
        onSettingsOpen={onSettingsOpen}
        headlessBlockMedia={headlessBlockMedia}
        onToggleHeadlessBlockMedia={onToggleHeadlessBlockMedia}
        wallpapers={wallpapers}
        activeWallpaperId={activeWallpaperId}
        onSelectWallpaper={onSelectWallpaper}
        onUploadWallpaper={onUploadWallpaper}
        onDeleteCustomWallpaper={onDeleteCustomWallpaper}
        vbrowserPlusConfig={vbrowserPlusConfig}
      />

      {isLoading && (
        <div
          className="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] overflow-hidden bg-white/[0.08]"
          aria-hidden="true"
        >
          <div className="horizon-progress-bar h-full w-1/3 bg-white/85" />
        </div>
      )}
    </header>
  );
}
