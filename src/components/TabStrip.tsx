import { Plus, Search, X } from 'lucide-react';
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
): { dotClass: string; iconClass: string; ringClass: string; label: string } {
  if (proxyMode === 'browser') {
    return {
      dotClass: 'bg-blue-400',
      iconClass: 'text-blue-400',
      ringClass: 'border-t-blue-300',
      label: 'HrzEngine',
    };
  }
  if (proxyMode === 'browser_plus') {
    return {
      dotClass: 'bg-purple-400',
      iconClass: 'text-purple-400',
      ringClass: 'border-t-purple-300',
      label: 'HrzScram',
    };
  }
  if (proxyMode === 'headless') {
    return headlessRenderMode === 'screenshot'
      ? {
          dotClass: 'bg-yellow-400',
          iconClass: 'text-yellow-400',
          ringClass: 'border-t-yellow-300',
          label: 'Headless (Screenshot)',
        }
      : {
          dotClass: 'bg-green-400',
          iconClass: 'text-green-400',
          ringClass: 'border-t-green-300',
          label: 'Headless (DOM)',
        };
  }
  return {
    dotClass: 'bg-white',
    iconClass: 'text-white',
    ringClass: 'border-t-white',
    label: 'HTML',
  };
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
          const isSearchTab = tab.proxySrc === 'search';
          const tabMode = isSearchTab ? mode : (tab.proxyMode ?? mode);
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
              <span
                className="relative mr-1.5 flex h-[13px] w-[13px] shrink-0 items-center justify-center"
                title={indicator.label}
                aria-hidden="true"
              >
                {tab.isLoading && (
                  <span
                    className={`absolute inset-0 animate-spin rounded-full border-[1.25px] border-white/20 ${indicator.ringClass}`}
                  />
                )}
                {isSearchTab ? (
                  <Search
                    className={`shrink-0 transition-all duration-150 ${indicator.iconClass} ${
                      tab.isLoading ? 'h-[7.5px] w-[7.5px]' : 'h-[10px] w-[10px]'
                    }`}
                  />
                ) : (
                  <span
                    className={`shrink-0 rounded-full transition-all duration-150 ${indicator.dotClass} ${
                      tab.isLoading ? 'h-[5px] w-[5px]' : 'h-[7px] w-[7px]'
                    }`}
                  />
                )}
              </span>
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
