import type Database from 'better-sqlite3';

export interface BookmarkRecord {
  id: number;
  title: string;
  url: string;
  folder: string;
  createdAt: number;
  updatedAt: number;
}

interface BookmarkRow {
  id: number;
  title: string;
  url: string;
  folder: string;
  created_at: number;
  updated_at: number;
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
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  listAll(): BookmarkRecord[] {
    const rows = this.db
      .prepare('SELECT id, title, url, folder, created_at, updated_at FROM bookmarks ORDER BY updated_at DESC, id DESC')
      .all() as BookmarkRow[];
    return rows.map(mapRow);
  }

  upsert(title: string, url: string, folder: string = 'default'): BookmarkRecord {
    const now = Date.now();
    const cleanTitle = title.trim().slice(0, 240) || url;
    const cleanFolder = folder.trim().slice(0, 64) || 'default';

    this.db
      .prepare(
        `INSERT INTO bookmarks (title, url, folder, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           title = excluded.title,
           folder = excluded.folder,
           updated_at = excluded.updated_at`
      )
      .run(cleanTitle, url, cleanFolder, now, now);

    const row = this.db
      .prepare('SELECT id, title, url, folder, created_at, updated_at FROM bookmarks WHERE url = ?')
      .get(url) as BookmarkRow;
    return mapRow(row);
  }

  deleteById(id: number): boolean {
    const info = this.db.prepare('DELETE FROM bookmarks WHERE id = ?').run(id);
    return info.changes > 0;
  }

  deleteByUrl(url: string): boolean {
    const info = this.db.prepare('DELETE FROM bookmarks WHERE url = ?').run(url);
    return info.changes > 0;
  }
}
