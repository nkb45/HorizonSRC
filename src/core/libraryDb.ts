import type { BookmarkItem, HistoryItem } from './types';

const DB_NAME = 'horizonsrc-library';
const DB_VERSION = 1;
const BOOKMARKS_STORE = 'bookmarks';
const HISTORY_STORE = 'history';
const MAX_HISTORY_ENTRIES = 500;
const DEDUP_WINDOW_MS = 10_000;

let dbPromise: Promise<IDBDatabase> | null = null;
let fallbackBookmarks: BookmarkItem[] = [];
let fallbackHistory: HistoryItem[] = [];
let fallbackNextBookmarkId = 1;
let fallbackNextHistoryId = 1;

export function normalizeLibraryUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function deriveDefaultTitle(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

function hasIndexedDb(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

function openLibraryDb(): Promise<IDBDatabase> {
  if (!hasIndexedDb()) {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(BOOKMARKS_STORE)) {
          const bmStore = db.createObjectStore(BOOKMARKS_STORE, {
            keyPath: 'id',
            autoIncrement: true,
          });
          bmStore.createIndex('url', 'url', { unique: true });
        }
        if (!db.objectStoreNames.contains(HISTORY_STORE)) {
          const histStore = db.createObjectStore(HISTORY_STORE, {
            keyPath: 'id',
            autoIncrement: true,
          });
          histStore.createIndex('visitedAt', 'visitedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error('Failed to open IndexedDB'));
      };
    });
  }
  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function listBookmarks(): Promise<BookmarkItem[]> {
  try {
    const db = await openLibraryDb();
    const tx = db.transaction(BOOKMARKS_STORE, 'readonly');
    const items = await reqToPromise(tx.objectStore(BOOKMARKS_STORE).getAll() as IDBRequest<BookmarkItem[]>);
    await txDone(tx);
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [...fallbackBookmarks].sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

export async function toggleBookmark(
  rawUrl: string,
  rawTitle?: string
): Promise<{ added: boolean; items: BookmarkItem[] }> {
  const url = normalizeLibraryUrl(rawUrl);
  if (!url) {
    return { added: false, items: await listBookmarks() };
  }
  const title = (rawTitle || '').trim() || deriveDefaultTitle(url);
  const now = Date.now();

  try {
    const db = await openLibraryDb();
    const tx = db.transaction(BOOKMARKS_STORE, 'readwrite');
    const store = tx.objectStore(BOOKMARKS_STORE);
    const existing = (await reqToPromise(store.index('url').get(url))) as BookmarkItem | undefined;
    let added = false;
    if (existing) {
      store.delete(existing.id);
    } else {
      store.add({
        title,
        url,
        folder: 'General',
        createdAt: now,
        updatedAt: now,
      });
      added = true;
    }
    await txDone(tx);
    return { added, items: await listBookmarks() };
  } catch {
    const idx = fallbackBookmarks.findIndex((item) => item.url === url);
    let added = false;
    if (idx !== -1) {
      fallbackBookmarks.splice(idx, 1);
    } else {
      fallbackBookmarks.push({
        id: fallbackNextBookmarkId++,
        title,
        url,
        folder: 'General',
        createdAt: now,
        updatedAt: now,
      });
      added = true;
    }
    return { added, items: [...fallbackBookmarks].sort((a, b) => b.updatedAt - a.updatedAt) };
  }
}

export async function deleteBookmarkById(id: number): Promise<BookmarkItem[]> {
  try {
    const db = await openLibraryDb();
    const tx = db.transaction(BOOKMARKS_STORE, 'readwrite');
    tx.objectStore(BOOKMARKS_STORE).delete(id);
    await txDone(tx);
    return await listBookmarks();
  } catch {
    fallbackBookmarks = fallbackBookmarks.filter((item) => item.id !== id);
    return [...fallbackBookmarks].sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

export async function listHistory(limit: number = MAX_HISTORY_ENTRIES): Promise<HistoryItem[]> {
  try {
    const db = await openLibraryDb();
    const tx = db.transaction(HISTORY_STORE, 'readonly');
    const items = await reqToPromise(tx.objectStore(HISTORY_STORE).getAll() as IDBRequest<HistoryItem[]>);
    await txDone(tx);
    return items.sort((a, b) => b.visitedAt - a.visitedAt).slice(0, limit);
  } catch {
    return [...fallbackHistory].sort((a, b) => b.visitedAt - a.visitedAt).slice(0, limit);
  }
}

export async function recordHistoryEntry(
  rawUrl: string,
  rawTitle?: string,
  tabId: string = ''
): Promise<HistoryItem[]> {
  const url = normalizeLibraryUrl(rawUrl);
  if (!url) {
    return await listHistory();
  }
  const title = (rawTitle || '').trim() || deriveDefaultTitle(url);
  const now = Date.now();

  try {
    const db = await openLibraryDb();
    const tx = db.transaction(HISTORY_STORE, 'readwrite');
    const store = tx.objectStore(HISTORY_STORE);
    const all = (await reqToPromise(store.getAll() as IDBRequest<HistoryItem[]>)).sort(
      (a, b) => b.visitedAt - a.visitedAt
    );

    const latest = all[0];
    if (latest && latest.url === url && now - latest.visitedAt < DEDUP_WINDOW_MS) {
      if (title && title !== latest.title) {
        store.put({ ...latest, title, visitedAt: now });
      }
    } else {
      store.add({
        tabId,
        title,
        url,
        statusCode: 200,
        visitedAt: now,
      });
      if (all.length >= MAX_HISTORY_ENTRIES) {
        const toDelete = all.slice(MAX_HISTORY_ENTRIES - 1);
        for (const old of toDelete) {
          store.delete(old.id);
        }
      }
    }
    await txDone(tx);
    return await listHistory();
  } catch {
    const sorted = [...fallbackHistory].sort((a, b) => b.visitedAt - a.visitedAt);
    const latest = sorted[0];
    if (latest && latest.url === url && now - latest.visitedAt < DEDUP_WINDOW_MS) {
      latest.title = title || latest.title;
      latest.visitedAt = now;
    } else {
      fallbackHistory.push({
        id: fallbackNextHistoryId++,
        tabId,
        title,
        url,
        statusCode: 200,
        visitedAt: now,
      });
      if (fallbackHistory.length > MAX_HISTORY_ENTRIES) {
        fallbackHistory = fallbackHistory
          .sort((a, b) => b.visitedAt - a.visitedAt)
          .slice(0, MAX_HISTORY_ENTRIES);
      }
    }
    return [...fallbackHistory].sort((a, b) => b.visitedAt - a.visitedAt);
  }
}

export async function updateLatestHistoryTitle(
  rawUrl: string,
  rawTitle: string
): Promise<HistoryItem[] | null> {
  const url = normalizeLibraryUrl(rawUrl);
  const title = rawTitle.trim();
  if (!url || !title || title === url) return null;

  try {
    const db = await openLibraryDb();
    const tx = db.transaction(HISTORY_STORE, 'readwrite');
    const store = tx.objectStore(HISTORY_STORE);
    const all = (await reqToPromise(store.getAll() as IDBRequest<HistoryItem[]>)).sort(
      (a, b) => b.visitedAt - a.visitedAt
    );
    const match = all.find((item) => item.url === url);
    if (!match || match.title === title) {
      await txDone(tx);
      return null;
    }
    store.put({ ...match, title });
    await txDone(tx);
    return await listHistory();
  } catch {
    const match = [...fallbackHistory]
      .sort((a, b) => b.visitedAt - a.visitedAt)
      .find((item) => item.url === url);
    if (!match || match.title === title) return null;
    match.title = title;
    return [...fallbackHistory].sort((a, b) => b.visitedAt - a.visitedAt);
  }
}

export async function deleteHistoryById(id: number): Promise<HistoryItem[]> {
  try {
    const db = await openLibraryDb();
    const tx = db.transaction(HISTORY_STORE, 'readwrite');
    tx.objectStore(HISTORY_STORE).delete(id);
    await txDone(tx);
    return await listHistory();
  } catch {
    fallbackHistory = fallbackHistory.filter((item) => item.id !== id);
    return [...fallbackHistory].sort((a, b) => b.visitedAt - a.visitedAt);
  }
}

export async function clearAllHistory(): Promise<void> {
  try {
    const db = await openLibraryDb();
    const tx = db.transaction(HISTORY_STORE, 'readwrite');
    tx.objectStore(HISTORY_STORE).clear();
    await txDone(tx);
  } catch {
    fallbackHistory = [];
  }
}
