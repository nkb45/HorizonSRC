export type ProxyMode = 'html' | 'browser' | 'browser_plus' | 'headless';

export interface BrowserTab {
  id: string;
  title: string;
  urlInput: string;
  currentUrl: string;
  proxySrc: string;
  proxyMode?: ProxyMode;
  historyStack: string[];
  historyIndex: number;
  isLoading: boolean;
  error: string | null;
}

export interface BookmarkItem {
  id: number;
  title: string;
  url: string;
  folder: string;
  createdAt: number;
  updatedAt: number;
}

export interface HistoryItem {
  id: number;
  tabId: string;
  title: string;
  url: string;
  statusCode: number;
  visitedAt: number;
}

export interface PersistedTabItem {
  id: string;
  title: string;
  url: string;
  position: number;
  isActive: boolean;
  updatedAt: number;
}

export type SessionStatus = 'initializing' | 'exchanging' | 'ready' | 'error';

export interface SessionState {
  status: SessionStatus;
  sessionId: string | null;
  csrfSecret: string | null;
  expiresAt: number | null;
  error: string | null;
}
