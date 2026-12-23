import { Loader2, Plus, X } from 'lucide-react';
import type { BrowserTab, ProxyMode } from '../core/types';

export type AppMode = ProxyMode;

interface TabStripProps {
  tabs: BrowserTab[];
  activeTabId: string;
  mode: ProxyMode;
  onSelectTab: (id: string) => void;
  onCreateTab: () => void;
  onCloseTab: (id: string) => void;
}

export function TabStrip({
  tabs,
  activeTabId,
  mode,
  onSelectTab,
  onCreateTab,
  onCloseTab,
}: TabStripProps) {
  return (
    <div
      className="flex h-7 shrink-0 items-end gap-1 border-b border-white/[0.12] bg-neutral-950/42 px-1.5 backdrop-blur-2xl backdrop-saturate-150"
      role="tablist"
      aria-label="Browser tabs"
    >
      <div className="flex h-full min-w-0 flex-1 items-end gap-1 overflow-x-auto">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const tabMode = tab.proxyMode ?? mode;
          const accentClass = tabMode === 'browser' ? 'bg-cyan-300/85' : 'bg-white/75';
          return (
            <div
              key={tab.id}
              className={`group relative flex max-w-[200px] min-w-[84px] shrink-0 items-center px-2 text-[11px] transition-colors ${
                isActive
                  ? 'h-[25px] rounded-t-[2px] border border-b-0 border-white/[0.16] bg-neutral-950/58 font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                  : 'mb-[2px] h-5.5 rounded-[2px] text-white/58 hover:bg-white/[0.08] hover:text-white/90'
              }`}
            >
              {isActive && (
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute right-0 top-0 left-0 h-[1.5px] ${accentClass}`}
                />
              )}
              {tab.isLoading && (
                <Loader2
                  aria-hidden="true"
                  className={`mr-1.5 h-2.5 w-2.5 shrink-0 animate-spin ${
                    tabMode === 'browser' ? 'text-cyan-300/90' : 'text-white/70'
                  }`}
                />
              )}
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onSelectTab(tab.id)}
                className="flex-1 cursor-pointer truncate whitespace-nowrap text-left focus-visible:outline-none"
                title={tab.title}
              >
                {tab.title}
              </button>
              <button
                type="button"
                onClick={() => onCloseTab(tab.id)}
                aria-label={`Close tab ${tab.title}`}
                className={`ml-1 flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/45 hover:bg-white/15 hover:text-white focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  isActive ? 'opacity-90' : 'opacity-55 group-hover:opacity-100'
                }`}
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          onClick={onCreateTab}
          aria-label="New tab"
          title="New tab (Ctrl+T)"
          className="mb-[2px] ml-0.5 flex h-5.5 w-5.5 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/60 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
        >
          <Plus className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
