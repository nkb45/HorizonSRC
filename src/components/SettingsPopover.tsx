import { Cookie, KeyRound, Settings, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AppMode } from './TabStrip';

interface SettingsPopoverProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  cookieCount?: number;
  canClearCookies?: boolean;
  onClearCookies?: () => void;
  onRotateKey?: () => void;
}

export function SettingsPopover({
  mode,
  onModeChange,
  cookieCount = 0,
  canClearCookies = false,
  onClearCookies,
  onRotateKey,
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
        {mode === 'browser' && (
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-cyan-300"
          />
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Settings"
            className="fixed top-[68px] right-2 z-50 w-52 rounded-[4px] border border-white/[0.16] bg-neutral-950/80 p-3 shadow-[0_14px_42px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-2xl backdrop-saturate-150"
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
                  ? 'bg-cyan-300/[0.20] text-cyan-100 shadow-[inset_0_1px_0_rgba(165,243,252,0.3)]'
                  : 'text-white/60 hover:text-white'
              }`}
            >
              VBroser
            </button>
          </div>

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
