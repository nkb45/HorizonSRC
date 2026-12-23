import { ArrowRight, ExternalLink, Github, X } from 'lucide-react';
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import type { ProxyMode } from '../core/types';

interface HomeInfoDialogProps {
  open: boolean;
  initialMode?: ProxyMode;
  onClose: () => void;
}

const HISTORY_ITEMS = [
  { year: '2024', name: 'GlacierSRC' },
  { year: '2025', name: 'CloakSRC' },
  { year: null, name: 'HorizonSRC' },
];

const GITHUB_LINKS = [
  { label: 'nkb45', href: 'https://github.com/nkb45' },
  { label: 'sharpner-JP', href: 'https://github.com/sharpner-JP' },
];

export function HomeInfoDialog({
  open,
  onClose,
}: HomeInfoDialogProps) {
  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/28 p-4 backdrop-blur-[2px] sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="horizon-info-title"
        onClick={(event) => event.stopPropagation()}
        className="relative flex w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/24 bg-neutral-950/38 text-white shadow-[0_24px_80px_rgba(0,0,0,0.48),inset_0_1px_0_rgba(255,255,255,0.24)] backdrop-blur-2xl backdrop-saturate-150"
      >
        <div className="flex items-start justify-between gap-4 border-b border-white/14 px-5 pt-4.5 pb-3.5">
          <div>
            <h2
              id="horizon-info-title"
              className="text-base font-semibold tracking-tight text-white drop-shadow-[0_1px_4px_rgba(0,0,0,0.35)]"
            >
              Info
            </h2>
            <p className="mt-0.5 text-xs text-white/72">
              HorizonSRC
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/72 hover:bg-white/14 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 px-5 py-4 text-[12.5px] leading-relaxed text-white/85">
          <section className="rounded-xl border border-white/14 bg-white/[0.06] p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]">
            <h3 className="text-[10.5px] font-medium tracking-wider text-white/55 uppercase">
              About SRC
            </h3>
            <p className="mt-1.5 text-white/88">
              <span className="font-semibold text-white">SRC</span> stands for{' '}
              <span className="font-medium text-white">SecretRoutingClient</span> — a browser-based
              client for encrypted URL routing and isolated web browsing.
            </p>
            <p className="mt-1.5 text-xs text-white/65">
              Built with AI.
            </p>
          </section>

          <section className="rounded-xl border border-white/14 bg-white/[0.06] p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]">
            <h3 className="text-[10.5px] font-medium tracking-wider text-white/55 uppercase">
              History
            </h3>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[12px] font-medium text-white/90">
              {HISTORY_ITEMS.map((item, idx) => (
                <span key={item.name} className="inline-flex items-center gap-2 whitespace-nowrap">
                  <span>
                    {item.year && (
                      <span className="mr-1 font-mono text-[11px] tabular-nums text-white/55">
                        {item.year}
                      </span>
                    )}
                    {item.name}
                  </span>
                  {idx < HISTORY_ITEMS.length - 1 && (
                    <ArrowRight className="h-3 w-3 text-white/45" aria-hidden="true" />
                  )}
                </span>
              ))}
            </div>
          </section>

          <div className="grid grid-cols-2 gap-2">
            {GITHUB_LINKS.map((link) => (
              <a
                key={link.href}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between gap-2 rounded-xl border border-white/16 bg-white/[0.06] px-3 py-2 text-[12px] font-medium text-white/88 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] transition-colors hover:border-white/32 hover:bg-white/[0.12] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Github className="h-3.5 w-3.5 shrink-0 text-white/75" aria-hidden="true" />
                  <span className="truncate">{link.label}</span>
                </span>
                <ExternalLink className="h-3 w-3 shrink-0 text-white/45" aria-hidden="true" />
              </a>
            ))}
          </div>

          <p className="text-[11.5px] leading-relaxed text-white/62">
            <span className="font-mono text-white/85">Shift+Enter</span> HTML mode ·{' '}
            <span className="font-mono text-white/85">/</span> search ·{' '}
            <span className="font-mono text-white/85">Ctrl+L</span> URL ·{' '}
            <span className="font-mono text-white/85">Ctrl+T</span> new tab ·{' '}
            <span className="font-mono text-white/85">Ctrl+W</span> close
          </p>
        </div>

        <div className="flex items-center justify-between border-t border-white/12 px-5 py-2.5 text-[11.5px] text-white/62">
          <span>HorizonSRC</span>
          <span>nqb</span>
        </div>
      </div>
    </div>,
    document.body
  );
}
