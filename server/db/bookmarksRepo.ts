import type { BookmarkRow, InMemoryDatabase } from './database.ts';

export interface BookmarkRecord {
  id: number;
  title: string;
  url: string;
  folder: string;
  createdAt: number;
  updatedAt: number;
}

function mapRow(row: BookmarkRow): BookmarkRecord {
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    folder: row.folder,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class BookmarksRepository {
  private readonly db: InMemoryDatabase;

  constructor(db: InMemoryDatabase) {
    this.db = db;
  }

  listAll(): BookmarkRecord[] {
    const rows = Array.from(this.db.bookmarks.values()).sort(
      (a, b) => b.updated_at - a.updated_at || b.id - a.id
    );
    return rows.map(mapRow);
  }

  upsert(title: string, url: string, folder: string = 'default'): BookmarkRecord {
    const now = Date.now();
    const cleanTitle = title.trim().slice(0, 240) || url;
    const cleanFolder = folder.trim().slice(0, 64) || 'default';

    const existingId = this.db.bookmarksByUrl.get(url);
    if (existingId !== undefined) {
      const existing = this.db.bookmarks.get(existingId);
      if (existing) {
        const updated: BookmarkRow = {
          ...existing,
          title: cleanTitle,
          folder: cleanFolder,
          updated_at: now,
        };
        this.db.bookmarks.set(existingId, updated);
        return mapRow(updated);
      }
    }

    const id = this.db.nextBookmarkId++;
    const row: BookmarkRow = {
      id,
      title: cleanTitle,
      url,
      folder: cleanFolder,
      created_at: now,
      updated_at: now,
    };
    this.db.bookmarks.set(id, row);
    this.db.bookmarksByUrl.set(url, id);
    return mapRow(row);
  }

  deleteById(id: number): boolean {
    const existing = this.db.bookmarks.get(id);
    if (!existing) return false;
    this.db.bookmarks.delete(id);
    this.db.bookmarksByUrl.delete(existing.url);
    return true;
  }

  deleteByUrl(url: string): boolean {
    const id = this.db.bookmarksByUrl.get(url);
    if (id === undefined) return false;
    this.db.bookmarksByUrl.delete(url);
    return this.db.bookmarks.delete(id);
  }
}
