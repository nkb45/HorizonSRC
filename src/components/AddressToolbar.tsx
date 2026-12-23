import {
  ArrowLeft,
  ArrowRight,
  CornerDownLeft,
  Home,
  Lock,
  RotateCw,
} from 'lucide-react';
import type { FormEvent } from 'react';
import type { ProxyMode, SessionState } from '../core/types';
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
  cookieCount: number;
  canClearCookies: boolean;
  onModeChange: (mode: ProxyMode) => void;
  onUrlInputChange: (value: string) => void;
  onSubmitUrl: (rawUrl: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onReload: () => void;
  onGoHome: () => void;
  onRotateKey: () => void;
  onClearCookies: () => void;
}

const iconButtonClass =
  'flex h-6.5 w-6 sm:w-7 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/65 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent';

export function AddressToolbar({
  urlInput,
  currentUrl,
  canGoBack,
  canGoForward,
  isLoading,
  isReady,
  session,
  mode,
  cookieCount,
  canClearCookies,
  onModeChange,
  onUrlInputChange,
  onSubmitUrl,
  onGoBack,
  onGoForward,
  onReload,
  onGoHome,
  onRotateKey,
  onClearCookies,
}: AddressToolbarProps) {
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmitUrl(urlInput);
  };

  const sessionTitle =
    mode === 'browser'
      ? 'VBroser isolated encrypted session'
      : session.status === 'ready'
        ? 'HTML encrypted session — click to rotate key'
        : session.status === 'error'
          ? session.error || 'Connection error — click to retry'
          : 'Connecting...';

  const urlBarFocusClass =
    mode === 'browser'
      ? 'focus-within:border-cyan-300/45 focus-within:bg-black/52'
      : 'focus-within:border-white/40 focus-within:bg-black/50';

  return (
    <header className="relative flex h-9 shrink-0 items-center gap-0.5 border-b border-white/[0.12] bg-neutral-950/48 px-1 shadow-[0_6px_24px_rgba(0,0,0,0.32)] backdrop-blur-2xl backdrop-saturate-150 sm:gap-1 sm:px-2">
      <nav aria-label="Navigation" className="flex shrink-0 items-center gap-0 sm:gap-0.5">
        <button
          type="button"
          onClick={onGoBack}
          disabled={!canGoBack}
          aria-label="Back"
          title="Back"
          className={iconButtonClass}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onGoForward}
          disabled={!canGoForward}
          aria-label="Forward"
          title="Forward"
          className={iconButtonClass}
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onReload}
          disabled={!currentUrl}
          aria-label="Reload"
          title="Reload (Ctrl+R)"
          className={iconButtonClass}
        >
          <RotateCw className={`h-3 w-3 ${isLoading ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={onGoHome}
          aria-label="Home"
          title="Home"
          className={iconButtonClass}
        >
          <Home className="h-3.5 w-3.5" />
        </button>
      </nav>

      <form
        onSubmit={handleSubmit}
        className={`mr-auto ml-0.5 flex h-6.5 min-w-0 flex-1 max-w-2xl items-center rounded-[3px] border border-white/[0.14] bg-white/[0.07] px-1 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] transition-colors sm:ml-1 ${urlBarFocusClass}`}
      >
        {mode === 'html' ? (
          <button
            type="button"
            onClick={onRotateKey}
            aria-label="Rotate encryption key"
            title={sessionTitle}
            className={`flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] px-1 text-[11px] whitespace-nowrap focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
              session.status === 'error'
                ? 'text-red-300 hover:bg-red-500/20'
                : session.status === 'ready'
                  ? 'text-white/70 hover:bg-white/10 hover:text-white'
                  : 'text-white/45'
            }`}
          >
            <Lock className="h-3 w-3" />
            {session.status === 'error' ? <span className="hidden sm:inline">Retry</span> : null}
          </button>
        ) : (
          <span
            className="flex h-5 shrink-0 items-center px-1 text-cyan-300/90"
            title={sessionTitle}
          >
            <Lock className="h-3 w-3" aria-hidden="true" />
          </span>
        )}

        <label htmlFor="horizon-url-input" className="sr-only">
          URL
        </label>
        <input
          id="horizon-url-input"
          type="text"
          value={urlInput}
          onChange={(e) => onUrlInputChange(e.target.value)}
          placeholder="Search or URL"
          autoComplete="off"
          spellCheck={false}
          className="h-full min-w-0 flex-1 bg-transparent px-1 font-mono text-[12px] text-white placeholder:font-sans placeholder:text-white/48 focus:outline-none"
        />

        <button
          type="submit"
          disabled={!isReady}
          aria-label="Go"
          title="Go"
          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/60 hover:bg-white/12 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-30"
        >
          <CornerDownLeft className="h-3 w-3" />
        </button>
      </form>

      <SettingsPopover
        mode={mode}
        onModeChange={onModeChange}
        cookieCount={cookieCount}
        canClearCookies={canClearCookies}
        onClearCookies={onClearCookies}
        onRotateKey={onRotateKey}
      />

      {isLoading && (
        <div
          className="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] overflow-hidden bg-white/[0.08]"
          aria-hidden="true"
        >
          <div
            className={`horizon-progress-bar h-full w-1/3 ${
              mode === 'browser' ? 'bg-cyan-300/90' : 'bg-white/85'
            }`}
          />
        </div>
      )}
    </header>
  );
}
