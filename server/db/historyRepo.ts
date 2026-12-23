import type Database from 'better-sqlite3';

export interface HistoryRecord {
  id: number;
  tabId: string;
  title: string;
  url: string;
  statusCode: number;
  visitedAt: number;
}

interface HistoryRow {
  id: number;
  tab_id: string;
  title: string;
  url: string;
  status_code: number;
  visited_at: number;
}

function mapRow(row: HistoryRow): HistoryRecord {
  return {
    id: row.id,
    tabId: row.tab_id,
    title: row.title,
    url: row.url,
    statusCode: row.status_code,
    visitedAt: row.visited_at,
  };
}

export class HistoryRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  listRecent(limit: number = 100): HistoryRecord[] {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.db
      .prepare(
        'SELECT id, tab_id, title, url, status_code, visited_at FROM history ORDER BY visited_at DESC, id DESC LIMIT ?'
      )
      .all(safeLimit) as HistoryRow[];
    return rows.map(mapRow);
  }

  recordVisit(tabId: string, title: string, url: string, statusCode: number): HistoryRecord {
    const now = Date.now();
    const cleanTitle = title.trim().slice(0, 240) || url;
    const cleanTabId = tabId.trim().slice(0, 80) || 'default';

    const info = this.db
      .prepare(
        'INSERT INTO history (tab_id, title, url, status_code, visited_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(cleanTabId, cleanTitle, url, statusCode, now);

    const row = this.db
      .prepare(
        'SELECT id, tab_id, title, url, status_code, visited_at FROM history WHERE id = ?'
      )
      .get(info.lastInsertRowid) as HistoryRow;
    return mapRow(row);
  }

  deleteById(id: number): boolean {
    const info = this.db.prepare('DELETE FROM history WHERE id = ?').run(id);
    return info.changes > 0;
  }

  clearAll(): void {
    this.db.prepare('DELETE FROM history').run();
  }
}
