import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { BookmarkItem, HistoryItem } from '../core/types';

interface SideDrawerProps {
  isOpen: boolean;
  bookmarks: BookmarkItem[];
  history: HistoryItem[];
  onNavigate: (url: string) => void;
  onDeleteBookmark: (id: number) => void;
  onDeleteHistory: (id: number) => void;
  onClearHistory: () => void;
}

export function SideDrawer({
  isOpen,
  bookmarks,
  history,
  onNavigate,
  onDeleteBookmark,
  onDeleteHistory,
  onClearHistory,
}: SideDrawerProps) {
  const [section, setSection] = useState<'bookmarks' | 'history'>('bookmarks');

  if (!isOpen) return null;

  return (
    <aside
      aria-label="Bookmarks and history"
      className="flex max-h-[45vh] w-full shrink-0 flex-col border-t border-white/[0.18] bg-white/[0.08] shadow-[-8px_0_32px_rgba(0,0,0,0.22)] backdrop-blur-2xl backdrop-saturate-150 md:max-h-none md:w-72 md:border-t-0 md:border-l"
    >
      <div className="flex h-10 shrink-0 items-center gap-4 border-b border-white/[0.14] px-4">
        <button
          type="button"
          onClick={() => setSection('bookmarks')}
          className={`flex h-full shrink-0 cursor-pointer items-center gap-1.5 border-b text-xs whitespace-nowrap focus-visible:outline-none ${
            section === 'bookmarks'
              ? 'border-white font-medium text-white'
              : 'border-transparent text-white/55 hover:text-white'
          }`}
        >
          <span>Bookmarks</span>
          <span className="font-mono text-[11px] tabular-nums text-white/50">
            {bookmarks.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setSection('history')}
          className={`flex h-full shrink-0 cursor-pointer items-center gap-1.5 border-b text-xs whitespace-nowrap focus-visible:outline-none ${
            section === 'history'
              ? 'border-white font-medium text-white'
              : 'border-transparent text-white/55 hover:text-white'
          }`}
        >
          <span>History</span>
          <span className="font-mono text-[11px] tabular-nums text-white/50">
            {history.length}
          </span>
        </button>
      </div>

      {section === 'bookmarks' ? (
        <div className="flex-1 overflow-y-auto">
          {bookmarks.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-white/50">Empty</p>
          ) : (
            <ul className="divide-y divide-white/8">
              {bookmarks.map((bm) => (
                <li
                  key={bm.id}
                  className="group flex items-center justify-between gap-2 px-4 py-2.5 hover:bg-white/6"
                >
                  <button
                    type="button"
                    onClick={() => onNavigate(bm.url)}
                    className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none"
                    title={bm.url}
                  >
                    <div className="truncate text-[13px] text-white/95">{bm.title}</div>
                    <div className="truncate font-mono text-[11px] text-white/50">{bm.url}</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteBookmark(bm.id)}
                    aria-label={`Delete bookmark ${bm.title}`}
                    className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-white/45 opacity-70 hover:bg-white/12 hover:text-white group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div className="flex flex-1 flex-col overflow-hidden">
          {history.length > 0 && (
            <div className="flex shrink-0 justify-end border-b border-white/8 px-4 py-1.5">
              <button
                type="button"
                onClick={onClearHistory}
                className="cursor-pointer text-[11px] text-white/55 underline-offset-2 hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
              >
                Clear
              </button>
            </div>
          )}
          <div className="flex-1 overflow-y-auto">
            {history.length === 0 ? (
              <p className="px-4 py-8 text-center text-xs text-white/50">Empty</p>
            ) : (
              <ul className="divide-y divide-white/8">
                {history.map((item) => (
                  <li
                    key={item.id}
                    className="group flex items-center justify-between gap-2 px-4 py-2.5 hover:bg-white/6"
                  >
                    <button
                      type="button"
                      onClick={() => onNavigate(item.url)}
                      className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none"
                      title={item.url}
                    >
                      <div className="truncate text-[13px] text-white/95">{item.title}</div>
                      <div className="flex items-center gap-1.5 truncate font-mono text-[11px] text-white/50">
                        <span className="shrink-0 tabular-nums">{item.statusCode}</span>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{item.url}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteHistory(item.id)}
                      aria-label={`Delete history ${item.title}`}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded text-white/45 opacity-70 hover:bg-white/12 hover:text-white group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
