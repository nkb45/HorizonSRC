import { Clock, Search, Star, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { BookmarkItem, HistoryItem } from '../core/types';

const DRAWER_CLOSE_MS = 220;

interface SideDrawerProps {
  isOpen: boolean;
  bookmarks: BookmarkItem[];
  history: HistoryItem[];
  onClose: () => void;
  onNavigate: (url: string) => void;
  onDeleteBookmark: (id: number) => void;
  onDeleteHistory: (id: number) => void;
  onClearHistory: () => void;
}

function formatVisitedAt(ts: number): string {
  try {
    const date = new Date(ts);
    const now = new Date();
    const isToday =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (isToday) {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return date.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
  } catch {
    return '';
  }
}

function getDisplayHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function SideDrawer({
  isOpen,
  bookmarks,
  history,
  onClose,
  onNavigate,
  onDeleteBookmark,
  onDeleteHistory,
  onClearHistory,
}: SideDrawerProps) {
  const [section, setSection] = useState<'bookmarks' | 'history'>('bookmarks');
  const [query, setQuery] = useState('');
  const [rendered, setRendered] = useState(isOpen);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    if (isOpen) {
      setClosing(false);
      setRendered(true);
      return;
    }

    if (!rendered) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion) {
      setClosing(false);
      setRendered(false);
      return;
    }

    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      setRendered(false);
      setClosing(false);
      closeTimerRef.current = null;
    }, DRAWER_CLOSE_MS);
  }, [isOpen, rendered]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredBookmarks = useMemo(() => {
    if (!normalizedQuery) return bookmarks;
    return bookmarks.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.url.toLowerCase().includes(normalizedQuery)
    );
  }, [bookmarks, normalizedQuery]);

  const filteredHistory = useMemo(() => {
    if (!normalizedQuery) return history;
    return history.filter(
      (item) =>
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.url.toLowerCase().includes(normalizedQuery)
    );
  }, [history, normalizedQuery]);

  if (!rendered) return null;

  return (
    <aside
      aria-label="Bookmarks and history"
      className={`absolute inset-y-0 right-0 z-30 flex w-[min(85vw,264px)] flex-col border-l border-white/[0.14] bg-neutral-950/78 text-white shadow-[-14px_0_40px_rgba(0,0,0,0.48),inset_1px_0_0_rgba(255,255,255,0.08)] backdrop-blur-2xl backdrop-saturate-150 will-change-transform md:w-64 ${
        closing ? 'drawer-slide-out pointer-events-none' : 'drawer-slide-in'
      }`}
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-white/[0.12] px-3">
        <div className="flex h-full items-center gap-3">
          <button
            type="button"
            onClick={() => setSection('bookmarks')}
            className={`flex h-full shrink-0 cursor-pointer items-center gap-1 border-b text-[11px] whitespace-nowrap focus-visible:outline-none ${
              section === 'bookmarks'
                ? 'border-white font-medium text-white'
                : 'border-transparent text-white/55 hover:text-white'
            }`}
          >
            <Star className="h-3 w-3" aria-hidden="true" />
            <span>Bookmarks</span>
            <span className="font-mono text-[10px] tabular-nums text-white/45">
              {bookmarks.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSection('history')}
            className={`flex h-full shrink-0 cursor-pointer items-center gap-1 border-b text-[11px] whitespace-nowrap focus-visible:outline-none ${
              section === 'history'
                ? 'border-white font-medium text-white'
                : 'border-transparent text-white/55 hover:text-white'
            }`}
          >
            <Clock className="h-3 w-3" aria-hidden="true" />
            <span>History</span>
            <span className="font-mono text-[10px] tabular-nums text-white/45">
              {history.length}
            </span>
          </button>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close sidebar"
          className="flex h-5.5 w-5.5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] text-white/55 hover:bg-white/12 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
        >
          <X className="h-3 w-3" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.08] px-2.5 py-2">
        <div className="flex h-6.5 flex-1 items-center gap-1.5 rounded-[4px] border border-white/[0.10] bg-white/[0.05] px-2 focus-within:border-white/30">
          <Search className="h-3 w-3 shrink-0 text-white/40" aria-hidden="true" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={section === 'bookmarks' ? 'Filter bookmarks...' : 'Filter history...'}
            className="h-full min-w-0 flex-1 bg-transparent text-[11px] text-white placeholder:text-white/40 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear filter"
              className="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center text-white/45 hover:text-white"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
        {section === 'history' && history.length > 0 && (
          <button
            type="button"
            onClick={onClearHistory}
            className="shrink-0 cursor-pointer rounded-[3px] px-1.5 py-1 text-[10px] font-medium text-white/55 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
          >
            Clear
          </button>
        )}
      </div>

      {section === 'bookmarks' ? (
        <div className="flex-1 overflow-y-auto">
          {filteredBookmarks.length === 0 ? (
            <p className="px-4 py-8 text-center text-[11px] text-white/45">
              {normalizedQuery ? 'No matches' : 'No bookmarks yet'}
            </p>
          ) : (
            <ul className="divide-y divide-white/[0.06]">
              {filteredBookmarks.map((bm) => (
                <li
                  key={bm.id}
                  className="group flex items-center justify-between gap-2 px-3 py-2 hover:bg-white/[0.06]"
                >
                  <button
                    type="button"
                    onClick={() => onNavigate(bm.url)}
                    className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none"
                    title={bm.url}
                  >
                    <div className="truncate text-[11.5px] font-medium text-white/92">
                      {bm.title}
                    </div>
                    <div className="truncate font-mono text-[10px] text-white/45">
                      {getDisplayHost(bm.url)}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteBookmark(bm.id)}
                    aria-label={`Delete bookmark ${bm.title}`}
                    className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-white/40 opacity-60 hover:bg-white/12 hover:text-white group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          {filteredHistory.length === 0 ? (
            <p className="px-4 py-8 text-center text-[11px] text-white/45">
              {normalizedQuery ? 'No matches' : 'No history yet'}
            </p>
          ) : (
            <ul className="divide-y divide-white/[0.06]">
              {filteredHistory.map((item) => (
                <li
                  key={item.id}
                  className="group flex items-center justify-between gap-2 px-3 py-2 hover:bg-white/[0.06]"
                >
                  <button
                    type="button"
                    onClick={() => onNavigate(item.url)}
                    className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none"
                    title={item.url}
                  >
                    <div className="truncate text-[11.5px] font-medium text-white/92">
                      {item.title}
                    </div>
                    <div className="flex items-center gap-1.5 truncate font-mono text-[10px] text-white/45">
                      <span className="shrink-0 tabular-nums">{formatVisitedAt(item.visitedAt)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{getDisplayHost(item.url)}</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteHistory(item.id)}
                    aria-label={`Delete history ${item.title}`}
                    className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-white/40 opacity-60 hover:bg-white/12 hover:text-white group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </aside>
  );
}
