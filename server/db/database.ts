import { config } from '../config.ts';

export interface BookmarkRow {
  id: number;
  title: string;
  url: string;
  folder: string;
  created_at: number;
  updated_at: number;
}

export interface HistoryRow {
  id: number;
  tab_id: string;
  title: string;
  url: string;
  status_code: number;
  visited_at: number;
}

export interface TabRow {
  id: string;
  title: string;
  url: string;
  position: number;
  is_active: number;
  updated_at: number;
}

export interface InMemoryDatabase {
  bookmarks: Map<number, BookmarkRow>;
  bookmarksByUrl: Map<string, number>;
  history: Map<number, HistoryRow>;
  tabs: TabRow[];
  nextBookmarkId: number;
  nextHistoryId: number;
}

let dbInstance: InMemoryDatabase | null = null;

export function createDatabase(_sqlitePath: string = config.sqlitePath): InMemoryDatabase {
  // In-memory replacement for better-sqlite3 (ephemeral container; no native compilation)
  return {
    bookmarks: new Map<number, BookmarkRow>(),
    bookmarksByUrl: new Map<string, number>(),
    history: new Map<number, HistoryRow>(),
    tabs: [],
    nextBookmarkId: 1,
    nextHistoryId: 1,
  };
}

export function getDatabase(): InMemoryDatabase {
  if (!dbInstance) {
    dbInstance = createDatabase();
  }
  return dbInstance;
}
