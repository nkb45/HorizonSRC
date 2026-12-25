import { Loader2, Plus, Search, X } from 'lucide-react';
import type { HeadlessRenderMode } from '../core/headlessClient';
import type { BrowserTab, ProxyMode } from '../core/types';

export type AppMode = ProxyMode;

interface TabStripProps {
  tabs: BrowserTab[];
  activeTabId: string;
  mode: ProxyMode;
  headlessRenderMode?: HeadlessRenderMode;
  isHome?: boolean;
  onSelectTab: (id: string) => void;
  onCreateTab: () => void;
  onCloseTab: (id: string) => void;
}

function getTabModeIndicator(
  proxyMode: ProxyMode,
  headlessRenderMode: HeadlessRenderMode
): { dotClass: string; label: string } {
  if (proxyMode === 'browser') {
    return { dotClass: 'bg-blue-400', label: 'HrzEngine' };
  }
  if (proxyMode === 'browser_plus') {
    return { dotClass: 'bg-purple-400', label: 'HrzScram' };
  }
  if (proxyMode === 'headless') {
    return headlessRenderMode === 'screenshot'
      ? { dotClass: 'bg-yellow-400', label: 'Headless (Screenshot)' }
      : { dotClass: 'bg-green-400', label: 'Headless (DOM)' };
  }
  return { dotClass: 'bg-white', label: 'HTML' };
}

export function TabStrip({
  tabs,
  activeTabId,
  mode,
  headlessRenderMode = 'dom',
  isHome = false,
  onSelectTab,
  onCreateTab,
  onCloseTab,
}: TabStripProps) {
  return (
    <div
      className={`flex h-[25px] shrink-0 items-end gap-1 border-b px-1.5 transition-colors duration-300 ${
        isHome
          ? 'border-white/[0.06] bg-neutral-950/18 backdrop-blur-md backdrop-saturate-125'
          : 'border-white/[0.12] bg-neutral-950/42 backdrop-blur-2xl backdrop-saturate-150'
      }`}
      role="tablist"
      aria-label="Browser tabs"
    >
      <div className="flex h-full min-w-0 flex-1 items-end gap-1 overflow-x-auto">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const tabMode = tab.proxyMode ?? mode;
          const indicator = getTabModeIndicator(tabMode, headlessRenderMode);
          return (
            <div
              key={tab.id}
              className={`group relative flex w-[198px] shrink-0 items-center px-1.5 text-[10px] transition-colors ${
                isActive
                  ? isHome
                    ? 'h-[22px] rounded-t-[2px] border border-b-0 border-white/[0.12] bg-neutral-950/32 font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                    : 'h-[22px] rounded-t-[2px] border border-b-0 border-white/[0.16] bg-neutral-950/58 font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                  : 'mb-[1.5px] h-[19px] rounded-[2px] text-white/68 hover:bg-white/[0.10] hover:text-white'
              }`}
            >
              {tab.proxySrc === 'search' ? (
                <Search
                  className="mr-1.5 h-[9px] w-[9px] shrink-0 text-sky-300"
                  aria-hidden="true"
                />
              ) : (
                <span
                  className={`mr-1.5 h-[7px] w-[7px] shrink-0 rounded-full ${indicator.dotClass}`}
                  title={indicator.label}
                  aria-hidden="true"
                />
              )}
              {tab.isLoading && (
                <Loader2
                  aria-hidden="true"
                  className="mr-1.5 h-[9px] w-[9px] shrink-0 animate-spin text-white/70"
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
                className={`ml-1 flex h-3 w-3 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/45 hover:bg-white/15 hover:text-white focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                  isActive ? 'opacity-90' : 'opacity-55 group-hover:opacity-100'
                }`}
              >
                <X className="h-[9px] w-[9px]" />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          onClick={onCreateTab}
          aria-label="New tab"
          title="New tab (Ctrl+T)"
          className="mb-[1.5px] ml-0.5 flex h-[19px] w-[19px] shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-white/60 hover:bg-white/[0.10] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
        >
          <Plus className="h-[11px] w-[11px]" />
        </button>
      </div>
    </div>
  );
}
