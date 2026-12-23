import { Check, Cookie, Film, Image, KeyRound, Settings, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  HeadlessEngineId,
  HeadlessRenderMode,
  HeadlessStatusSnapshot,
} from '../core/headlessClient';
import type { HomeWallpaper } from '../core/wallpapers';
import type { AppMode } from './TabStrip';

interface SettingsPopoverProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  cookieCount?: number;
  canClearCookies?: boolean;
  onClearCookies?: () => void;
  onRotateKey?: () => void;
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
}

export function SettingsPopover({
  mode,
  onModeChange,
  cookieCount = 0,
  canClearCookies = false,
  onClearCookies,
  onRotateKey,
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
}: SettingsPopoverProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onSettingsOpen?.();
        }}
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

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Settings"
            className="fixed top-[68px] right-2 z-50 w-64 rounded-[4px] border border-white/[0.16] bg-neutral-950/84 p-3 shadow-[0_14px_42px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-2xl backdrop-saturate-150"
          >
            <div className="mb-2 text-[10px] font-medium tracking-wider text-white/50 uppercase">
              Mode
            </div>
            <div
              className="grid grid-cols-3 gap-1 rounded-[3px] bg-white/[0.06] p-0.5 ring-1 ring-white/[0.10]"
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
                VBroser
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

            {mode === 'headless' && headlessStatus && !headlessStatus.available && (
              <p className="mt-2 rounded-[3px] border border-white/[0.12] bg-white/[0.06] px-2 py-1.5 text-[10.5px] leading-snug text-white/75">
                {headlessStatus.unavailableReason || 'Headless browser is unavailable.'}
              </p>
            )}

            {mode === 'headless' && onHeadlessEngineChange && (
              <div className="mt-3 border-t border-white/[0.10] pt-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[10px] font-medium tracking-wider text-white/50 uppercase">
                  <span>Engine</span>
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
                <div
                  className="grid grid-cols-2 gap-1 rounded-[3px] bg-white/[0.06] p-0.5 ring-1 ring-white/[0.10]"
                  role="group"
                  aria-label="Headless browser engine"
                >
                  {(
                    headlessStatus?.engines ?? [
                      { id: 'chromium' as const, label: 'Chromium', available: true, running: false, streamingMode: 'cdp' as const, unavailableReason: null },
                      { id: 'obscura' as const, label: 'Obscura', available: true, running: false, streamingMode: 'cdp' as const, unavailableReason: null },
                    ]
                  ).map((eng) => {
                    const isSelected = headlessEngine === eng.id;
                    return (
                      <button
                        key={eng.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        disabled={!eng.available}
                        title={
                          eng.available
                            ? `${eng.label} (${eng.id === 'obscura' ? 'Lightweight Rust+V8 CDP' : 'Full Chromium CDP'})`
                            : eng.unavailableReason || `${eng.label} unavailable`
                        }
                        onClick={() => onHeadlessEngineChange(eng.id)}
                        className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-[2px] px-1.5 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 disabled:cursor-not-allowed disabled:opacity-35 ${
                          isSelected
                            ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                            : 'text-white/60 hover:text-white'
                        }`}
                      >
                        {eng.running && (
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-white/85"
                          />
                        )}
                        <span>{eng.label}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-[10px] leading-snug text-white/45">
                  Chromium and Obscura run independently across tabs (no auto-switching).
                </p>

                {onHeadlessRenderModeChange && (() => {
                  const selectedEngInfo = headlessStatus?.engines.find(
                    (e) => e.id === headlessEngine
                  );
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
                  const selectedModeStatus = selectedEngInfo?.renderModes?.[headlessRenderMode];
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
                          const disabled = modeStatus ? !modeStatus.available : false;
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
                                  ? modeStatus?.reason || `${opt.label} unavailable on ${headlessEngine}`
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
                      {selectedEngInfo && !selectedEngInfo.available && (
                        <p className="mt-1.5 rounded-[3px] border border-white/[0.10] bg-white/[0.05] px-2 py-1 text-[10px] leading-snug text-white/70">
                          {selectedEngInfo.unavailableReason || `${selectedEngInfo.label} is unavailable.`}
                        </p>
                      )}
                      {selectedEngInfo?.available && selectedModeStatus && !selectedModeStatus.available && (
                        <p className="mt-1.5 rounded-[3px] border border-white/[0.10] bg-white/[0.05] px-2 py-1 text-[10px] leading-snug text-white/70">
                          {selectedModeStatus.reason}
                        </p>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {wallpapers.length > 0 && onSelectWallpaper && (
              <div className="mt-3 border-t border-white/[0.10] pt-2.5">
                <div className="mb-2 flex items-center gap-1.5 text-[10px] font-medium tracking-wider text-white/50 uppercase">
                  <Image className="h-3 w-3" aria-hidden="true" />
                  <span>Wallpaper</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {wallpapers.map((item, idx) => {
                    const isSelected = item.id === activeWallpaperId;
                    const isFeatured = idx === 0;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        onClick={() => onSelectWallpaper(item.id)}
                        className={`group relative cursor-pointer overflow-hidden rounded-[3px] border text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80 ${
                          isFeatured ? 'col-span-2' : ''
                        } ${
                          isSelected
                            ? 'border-white/85 shadow-[0_0_0_1px_rgba(255,255,255,0.28)]'
                            : 'border-white/14 hover:border-white/45'
                        }`}
                        style={{ backgroundImage: item.fallbackGradient }}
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
                    );
                  })}
                </div>
              </div>
            )}

            {(mode === 'browser' || mode === 'headless') && onClearCookies && (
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
                      setOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[3px] bg-white/[0.08] px-2.5 py-1.5 text-xs text-white/85 ring-1 ring-white/[0.10] transition-colors hover:bg-white/[0.14] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    Clear cookies
                  </button>
                </div>
              </div>
            )}

            {mode === 'html' && onRotateKey && (
              <div className="mt-3 border-t border-white/[0.10] pt-2.5">
                <button
                  type="button"
                  onClick={() => {
                    onRotateKey();
                    setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-[3px] bg-white/[0.08] px-2.5 py-1.5 text-xs text-white/85 ring-1 ring-white/[0.10] transition-colors hover:bg-white/[0.14] hover:text-white"
                >
                  <KeyRound className="h-3 w-3" aria-hidden="true" />
                  Rotate key
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
