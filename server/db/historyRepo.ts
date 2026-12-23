import type { HistoryRow, InMemoryDatabase } from './database.ts';

export interface HistoryRecord {
  id: number;
  tabId: string;
  title: string;
  url: string;
  statusCode: number;
  visitedAt: number;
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
  private readonly db: InMemoryDatabase;

  constructor(db: InMemoryDatabase) {
    this.db = db;
  }

  listRecent(limit: number = 100): HistoryRecord[] {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = Array.from(this.db.history.values())
      .sort((a, b) => b.visited_at - a.visited_at || b.id - a.id)
      .slice(0, safeLimit);
    return rows.map(mapRow);
  }

  recordVisit(tabId: string, title: string, url: string, statusCode: number): HistoryRecord {
    const now = Date.now();
    const cleanTitle = title.trim().slice(0, 240) || url;
    const cleanTabId = tabId.trim().slice(0, 80) || 'default';

    const id = this.db.nextHistoryId++;
    const row: HistoryRow = {
      id,
      tab_id: cleanTabId,
      title: cleanTitle,
      url,
      status_code: statusCode,
      visited_at: now,
    };
    this.db.history.set(id, row);
    return mapRow(row);
  }

  deleteById(id: number): boolean {
    return this.db.history.delete(id);
  }

  clearAll(): void {
    this.db.history.clear();
  }
}
