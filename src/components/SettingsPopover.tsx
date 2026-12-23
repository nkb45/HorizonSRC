import { Check, Cookie, Image, KeyRound, Settings, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { HomeWallpaper } from '../core/wallpapers';
import type { AppMode } from './TabStrip';

interface SettingsPopoverProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  cookieCount?: number;
  canClearCookies?: boolean;
  onClearCookies?: () => void;
  onRotateKey?: () => void;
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
        onClick={() => setOpen((prev) => !prev)}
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
              className="grid grid-cols-2 gap-1 rounded-[3px] bg-white/[0.06] p-0.5 ring-1 ring-white/[0.10]"
              role="group"
              aria-label="Proxy mode"
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === 'browser'}
                onClick={() => {
                  onModeChange('browser');
                  setOpen(false);
                }}
                className={`cursor-pointer rounded-[2px] px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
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
                aria-checked={mode === 'html'}
                onClick={() => {
                  onModeChange('html');
                  setOpen(false);
                }}
                className={`cursor-pointer rounded-[2px] px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  mode === 'html'
                    ? 'bg-white/[0.18] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                HTML
              </button>
            </div>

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

            {mode === 'browser' && onClearCookies && (
              <div className="mt-3 border-t border-white/[0.10] pt-2.5">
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
