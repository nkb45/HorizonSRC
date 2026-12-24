import {
  Check,
  ChevronDown,
  Cookie,
  Film,
  Image,
  Settings,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  getHeadlessEngineLabel,
  type HeadlessEngineId,
  type HeadlessRenderMode,
  type HeadlessStatusSnapshot,
} from '../core/headlessClient';
import type { VBrowserPlusConfig } from '../core/vbrowserPlusClient';
import type { HomeWallpaper } from '../core/wallpapers';
import type { AppMode } from './TabStrip';

interface SettingsPopoverProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  cookieCount?: number;
  canClearCookies?: boolean;
  onClearCookies?: () => void;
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

const CLOSE_ANIMATION_MS = 150;

export function SettingsPopover({
  mode,
  onModeChange,
  cookieCount = 0,
  canClearCookies = false,
  onClearCookies,
  headlessStatus = null,
  headlessEngine = 'chromium',
  onHeadlessEngineChange,
  headlessRenderMode = 'dom',
  onHeadlessRenderModeChange,
  onStopHeadlessEngine,
  onSettingsOpen,
  headlessBlockMedia = true,
  onToggleHeadlessBlockMedia,
  wallpapers = [],
  activeWallpaperId,
  onSelectWallpaper,
  onUploadWallpaper,
  onDeleteCustomWallpaper,
  vbrowserPlusConfig = null,
}: SettingsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [closing, setClosing] = useState(false);
  const [engineMenuOpen, setEngineMenuOpen] = useState(false);
  const [isUploadingWallpaper, setIsUploadingWallpaper] = useState(false);
  const [wallpaperUploadError, setWallpaperUploadError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const engineDropdownRef = useRef<HTMLDivElement | null>(null);
  const wallpaperInputRef = useRef<HTMLInputElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const setPopoverOpen = useCallback(
    (next: boolean) => {
      clearCloseTimer();
      if (next) {
        setClosing(false);
        setRendered(true);
        setOpen(true);
        setWallpaperUploadError(null);
        onSettingsOpen?.();
        return;
      }

      setOpen(false);
      setEngineMenuOpen(false);

      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!rendered || prefersReducedMotion) {
        setClosing(false);
        setRendered(false);
        return;
      }

      setClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        setRendered(false);
        setClosing(false);
        closeTimerRef.current = null;
      }, CLOSE_ANIMATION_MS);
    },
    [clearCloseTimer, onSettingsOpen, rendered]
  );

  useEffect(() => {
    return () => {
      clearCloseTimer();
    };
  }, [clearCloseTimer]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        engineMenuOpen &&
        engineDropdownRef.current &&
        !engineDropdownRef.current.contains(target)
      ) {
        setEngineMenuOpen(false);
      }
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setPopoverOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (engineMenuOpen) {
          setEngineMenuOpen(false);
          return;
        }
        setPopoverOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [engineMenuOpen, open, setPopoverOpen]);

  useEffect(() => {
    if (mode !== 'headless') {
      setEngineMenuOpen(false);
    }
  }, [mode]);

  const handleWallpaperFileChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !onUploadWallpaper) return;

    setWallpaperUploadError(null);
    setIsUploadingWallpaper(true);
    try {
      await onUploadWallpaper(file);
    } catch (err) {
      setWallpaperUploadError(
        err instanceof Error ? err.message : 'Failed to load image file.'
      );
    } finally {
      setIsUploadingWallpaper(false);
    }
  };

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setPopoverOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Settings"
        title="Settings"
        className={`relative flex h-6.5 w-6 sm:w-7 cursor-pointer items-center justify-center rounded-[2px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
          open
            ? 'bg-white/[0.16] text-white'
            : 'text-white/70 hover:bg-white/[0.10] hover:text-white'
        }`}
      >
        <Settings className="h-3.5 w-3.5" />
      </button>

      {rendered &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Settings"
            className={`fixed top-[68px] right-2 z-50 max-h-[calc(100vh-80px)] w-72 overflow-y-auto rounded-[4px] border border-white/[0.16] bg-neutral-950/88 p-3 shadow-[0_14px_42px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-2xl backdrop-saturate-150 ${
              closing ? 'settings-panel-exit pointer-events-none' : 'settings-panel-enter'
            }`}
          >
            <div className="mb-2 text-[10px] font-medium tracking-wider text-white/50 uppercase">
              Mode
            </div>
            <div
              className="grid grid-cols-2 gap-1 rounded-[3px] bg-white/[0.06] p-0.5 ring-1 ring-white/[0.10]"
              role="group"
              aria-label="Proxy mode"
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === 'browser'}
                onClick={() => onModeChange('browser')}
                className={`cursor-pointer rounded-[2px] px-1.5 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  mode === 'browser'
                    ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                VBrowser
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === 'browser_plus'}
                onClick={() => onModeChange('browser_plus')}
                className={`cursor-pointer rounded-[2px] px-1.5 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  mode === 'browser_plus'
                    ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                VBrowser+
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === 'headless'}
                onClick={() => onModeChange('headless')}
                className={`cursor-pointer rounded-[2px] px-1.5 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  mode === 'headless'
                    ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                Headless
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === 'html'}
                onClick={() => onModeChange('html')}
                className={`cursor-pointer rounded-[2px] px-1.5 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  mode === 'html'
                    ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                HTML
              </button>
            </div>

            {mode === 'browser_plus' && vbrowserPlusConfig && !vbrowserPlusConfig.available && (
              <p className="mt-2 rounded-[3px] border border-white/[0.12] bg-white/[0.06] px-2 py-1.5 text-[10.5px] leading-snug text-white/75">
                {vbrowserPlusConfig.unavailableReason || 'VBrowser+ separate proxy origin is not configured.'}
              </p>
            )}

            {mode === 'headless' && headlessStatus && !headlessStatus.available && (
              <p className="mt-2 rounded-[3px] border border-white/[0.12] bg-white/[0.06] px-2 py-1.5 text-[10.5px] leading-snug text-white/75">
                {headlessStatus.unavailableReason || 'Headless browser is unavailable.'}
              </p>
            )}

            {mode === 'headless' && onHeadlessEngineChange && (() => {
              const engineList = headlessStatus?.engines ?? [
                {
                  id: 'chromium' as const,
                  label: 'Chromium',
                  available: true,
                  running: false,
                  streamingMode: 'cdp' as const,
                  unavailableReason: null,
                },
                {
                  id: 'obscura' as const,
                  label: 'Obscura',
                  available: true,
                  running: false,
                  streamingMode: 'cdp' as const,
                  unavailableReason: null,
                },
                {
                  id: 'lightpanda' as const,
                  label: 'Lightpanda',
                  available: true,
                  running: false,
                  streamingMode: 'cdp' as const,
                  unavailableReason: null,
                },
              ];
              const selectedEngInList =
                engineList.find((e) => e.id === headlessEngine) ?? engineList[0];

              return (
                <div className="mt-3 border-t border-white/[0.10] pt-2.5">
                  <div className="mb-1.5 flex items-center justify-between text-[10px] font-medium tracking-wider text-white/50 uppercase">
                    <span id="horizon-headless-engine-label">Engine</span>
                    {headlessStatus?.browserRunning && onStopHeadlessEngine && (
                      <button
                        type="button"
                        onClick={() => onStopHeadlessEngine()}
                        className="cursor-pointer rounded-[2px] border border-white/[0.18] bg-white/[0.08] px-1.5 py-0.5 text-[9.5px] normal-case tracking-normal text-white/85 hover:bg-white/[0.18] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                      >
                        Stop all
                      </button>
                    )}
                  </div>

                  <div ref={engineDropdownRef} className="relative">
                    <button
                      type="button"
                      id="horizon-headless-engine-select"
                      aria-labelledby="horizon-headless-engine-label"
                      aria-haspopup="listbox"
                      aria-expanded={engineMenuOpen}
                      onClick={() => setEngineMenuOpen((prev) => !prev)}
                      className={`flex w-full cursor-pointer items-center justify-between rounded-[3px] border px-2.5 py-1.5 text-left text-[11.5px] font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                        engineMenuOpen
                          ? 'border-white/35 bg-white/[0.14]'
                          : 'border-white/[0.12] bg-white/[0.08] hover:bg-white/[0.12]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {selectedEngInList?.running && (
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.75)]"
                          />
                        )}
                        <span className="truncate">
                          {selectedEngInList?.label ?? getHeadlessEngineLabel(headlessEngine)}
                        </span>
                        {selectedEngInList && !selectedEngInList.available && (
                          <span className="text-[10px] font-normal text-white/45">
                            Unavailable
                          </span>
                        )}
                      </span>
                      <ChevronDown
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 shrink-0 text-white/60 transition-transform duration-150 ${
                          engineMenuOpen ? 'rotate-180 text-white/90' : ''
                        }`}
                      />
                    </button>

                    {engineMenuOpen && (
                      <ul
                        role="listbox"
                        aria-labelledby="horizon-headless-engine-label"
                        className="dropdown-panel-enter absolute top-full right-0 left-0 z-20 mt-1 overflow-hidden rounded-[3px] border border-white/[0.18] bg-neutral-950/96 p-0.5 shadow-[0_12px_32px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.14)] backdrop-blur-2xl"
                      >
                        {engineList.map((eng) => {
                          const isSelected = eng.id === headlessEngine;
                          return (
                            <li
                              key={eng.id}
                              role="option"
                              aria-selected={isSelected}
                              aria-disabled={!eng.available}
                            >
                              <button
                                type="button"
                                disabled={!eng.available}
                                onClick={() => {
                                  if (!eng.available) return;
                                  onHeadlessEngineChange(eng.id);
                                  setEngineMenuOpen(false);
                                }}
                                title={
                                  !eng.available && eng.unavailableReason
                                    ? eng.unavailableReason
                                    : undefined
                                }
                                className={`flex w-full cursor-pointer items-center justify-between rounded-[2px] px-2 py-1.5 text-left text-[11.5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-40 ${
                                  isSelected
                                    ? 'bg-white/[0.16] font-medium text-white'
                                    : 'text-white/75 hover:bg-white/[0.09] hover:text-white'
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      eng.running
                                        ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.75)]'
                                        : isSelected
                                          ? 'bg-white/80'
                                          : 'bg-transparent'
                                    }`}
                                  />
                                  <span className="truncate">{eng.label}</span>
                                </span>
                                <span className="ml-2 flex shrink-0 items-center gap-1.5">
                                  {eng.running && (
                                    <span className="text-[9.5px] text-emerald-300/85">
                                      Running
                                    </span>
                                  )}
                                  {!eng.available && (
                                    <span className="text-[9.5px] text-white/45">
                                      Unavailable
                                    </span>
                                  )}
                                  {isSelected && (
                                    <Check
                                      aria-hidden="true"
                                      className="h-3 w-3 text-white/90"
                                    />
                                  )}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  {headlessStatus?.available &&
                    selectedEngInList &&
                    !selectedEngInList.available &&
                    selectedEngInList.unavailableReason && (
                      <p className="mt-1.5 text-[10px] leading-snug text-white/55">
                        {selectedEngInList.unavailableReason}
                      </p>
                    )}

                  {onHeadlessRenderModeChange && (() => {
                    const selectedEngInfo = headlessStatus?.engines.find(
                      (e) => e.id === headlessEngine
                    );
                    const screenshotModeStatus = selectedEngInfo?.renderModes?.screenshot;
                    const screenshotUnsupported =
                      selectedEngInfo?.capabilities
                        ? !selectedEngInfo.capabilities.screenshot
                        : screenshotModeStatus
                          ? !screenshotModeStatus.available
                          : headlessEngine === 'lightpanda';
                    const modeOptions: Array<{
                      id: HeadlessRenderMode;
                      label: string;
                      hint: string;
                    }> = [
                      {
                        id: 'dom',
                        label: 'DOM Rendering',
                        hint: 'Live DOM/CSS mirror (scriptless sandbox)',
                      },
                      {
                        id: 'screenshot',
                        label: 'Screenshot',
                        hint: 'CDP JPEG screencast stream',
                      },
                    ];
                    return (
                      <div className="mt-2.5 border-t border-white/[0.08] pt-2.5">
                        <div className="mb-1.5 text-[10px] font-medium tracking-wider text-white/50 uppercase">
                          Display
                        </div>
                        <div
                          className="grid grid-cols-2 gap-1 rounded-[3px] bg-white/[0.06] p-0.5 ring-1 ring-white/[0.10]"
                          role="group"
                          aria-label="Headless display mode"
                        >
                          {modeOptions.map((opt) => {
                            const modeStatus = selectedEngInfo?.renderModes?.[opt.id];
                            const disabled =
                              opt.id === 'screenshot'
                                ? screenshotUnsupported
                                : modeStatus
                                  ? !modeStatus.available
                                  : false;
                            const isSelected = headlessRenderMode === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isSelected}
                                disabled={disabled}
                                title={
                                  disabled
                                    ? modeStatus?.reason ||
                                      `${opt.label} unavailable on ${getHeadlessEngineLabel(headlessEngine)}`
                                    : opt.hint
                                }
                                onClick={() => onHeadlessRenderModeChange(opt.id)}
                                className={`cursor-pointer rounded-[2px] px-1.5 py-1.5 text-[10.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-35 ${
                                  isSelected
                                    ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                                    : 'text-white/60 hover:text-white'
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                        {screenshotUnsupported && (
                          <p className="mt-1.5 text-[10px] leading-snug text-white/55">
                            {selectedEngInfo?.capabilities && !selectedEngInfo.capabilities.screenshot
                              ? `Screenshot is unavailable on ${getHeadlessEngineLabel(headlessEngine)} (DOM mode only).`
                              : screenshotModeStatus?.reason ||
                                `Screenshot is unavailable on ${getHeadlessEngineLabel(headlessEngine)}.`}
                          </p>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })()}

            {wallpapers.length > 0 && onSelectWallpaper && (
              <div className="mt-3 border-t border-white/[0.10] pt-2.5">
                <div className="mb-2 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[10px] font-medium tracking-wider text-white/50 uppercase">
                    <Image className="h-3 w-3" aria-hidden="true" />
                    <span>Wallpaper</span>
                  </div>
                  {onUploadWallpaper && (
                    <>
                      <input
                        ref={wallpaperInputRef}
                        type="file"
                        accept="image/*"
                        className="sr-only"
                        aria-label="Upload wallpaper image"
                        onChange={(ev) => void handleWallpaperFileChange(ev)}
                      />
                      <button
                        type="button"
                        disabled={isUploadingWallpaper}
                        onClick={() => wallpaperInputRef.current?.click()}
                        aria-label="Upload wallpaper"
                        title="Upload custom wallpaper"
                        className="flex h-5 cursor-pointer items-center gap-1 rounded-[2px] border border-white/[0.16] bg-white/[0.08] px-1.5 text-[9.5px] font-medium text-white/85 transition-colors hover:bg-white/[0.18] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <Upload className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>{isUploadingWallpaper ? 'Saving...' : 'Upload'}</span>
                      </button>
                    </>
                  )}
                </div>

                {wallpaperUploadError && (
                  <p role="alert" className="mb-2 text-[10px] leading-snug text-red-300">
                    {wallpaperUploadError}
                  </p>
                )}

                <div className="grid grid-cols-2 gap-1.5">
                  {wallpapers.map((item, idx) => {
                    const isSelected = item.id === activeWallpaperId;
                    const isFeatured = idx === 0;
                    return (
                      <div
                        key={item.id}
                        className={`group relative overflow-hidden rounded-[3px] border ${
                          isFeatured ? 'col-span-2' : ''
                        } ${
                          isSelected
                            ? 'border-white/85 shadow-[0_0_0_1px_rgba(255,255,255,0.28)]'
                            : 'border-white/14 hover:border-white/45'
                        }`}
                        style={{ backgroundImage: item.fallbackGradient }}
                      >
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={isSelected}
                          aria-label={`Select wallpaper ${item.title}`}
                          onClick={() => onSelectWallpaper(item.id)}
                          className="block w-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80"
                        >
                          <div
                            className={`relative w-full overflow-hidden ${
                              isFeatured ? 'aspect-[21/9]' : 'aspect-[16/9]'
                            }`}
                          >
                            <img
                              src={item.thumbSrc}
                              alt={item.title}
                              decoding="async"
                              referrerPolicy="no-referrer"
                              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                              style={{ objectPosition: item.objectPosition }}
                            />
                            <div className="absolute inset-0 bg-gradient-to-t from-black/72 via-black/12 to-transparent" />
                            {isSelected && (
                              <span
                                aria-hidden="true"
                                className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-white text-neutral-950 shadow-sm"
                              >
                                <Check className="h-2.5 w-2.5 stroke-[2.75]" />
                              </span>
                            )}
                            <span className="absolute right-1.5 bottom-1 left-1.5 truncate text-[10px] font-medium leading-tight text-white drop-shadow-[0_1px_4px_rgba(0,0,0,0.8)]">
                              {item.title}
                            </span>
                          </div>
                        </button>
                        {item.isCustom && onDeleteCustomWallpaper && (
                          <button
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              onDeleteCustomWallpaper(item.id);
                            }}
                            aria-label={`Remove custom wallpaper ${item.title}`}
                            title="Remove custom wallpaper"
                            className="absolute top-1 left-1 flex h-4 w-4 cursor-pointer items-center justify-center rounded-full bg-black/65 text-white/75 opacity-80 transition-opacity hover:bg-black/85 hover:text-white focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 group-hover:opacity-100"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {(mode === 'browser' || mode === 'browser_plus' || mode === 'headless') && onClearCookies && (
              <div className="mt-3 space-y-2 border-t border-white/[0.10] pt-2.5">
                {mode === 'headless' && onToggleHeadlessBlockMedia && (
                  <button
                    type="button"
                    aria-pressed={headlessBlockMedia}
                    onClick={() => onToggleHeadlessBlockMedia(!headlessBlockMedia)}
                    className="flex w-full cursor-pointer items-center justify-between rounded-[3px] bg-white/[0.06] px-2.5 py-1.5 text-[11px] text-white/80 ring-1 ring-white/[0.10] transition-colors hover:bg-white/[0.12] hover:text-white"
                  >
                    <span className="flex items-center gap-1.5">
                      <Film className="h-3 w-3" aria-hidden="true" />
                      Block heavy media
                    </span>
                    <span className="font-mono text-[10px] text-white/70">
                      {headlessBlockMedia ? 'ON' : 'OFF'}
                    </span>
                  </button>
                )}

                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-white/65">
                    <span className="flex items-center gap-1.5">
                      <Cookie className="h-3 w-3" aria-hidden="true" />
                      Cookies
                    </span>
                    <span className="font-mono tabular-nums text-white/85">{cookieCount}</span>
                  </div>
                  <button
                    type="button"
                    disabled={!canClearCookies}
                    onClick={() => {
                      onClearCookies();
                      setPopoverOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[3px] bg-white/[0.08] px-2.5 py-1.5 text-xs text-white/85 ring-1 ring-white/[0.10] transition-colors hover:bg-white/[0.14] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    Clear cookies
                  </button>
                </div>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
