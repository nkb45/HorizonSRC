import type Database from 'better-sqlite3';

export interface PersistedTabRecord {
  id: string;
  title: string;
  url: string;
  position: number;
  isActive: boolean;
  updatedAt: number;
}

interface TabRow {
  id: string;
  title: string;
  url: string;
  position: number;
  is_active: number;
  updated_at: number;
}

function mapRow(row: TabRow): PersistedTabRecord {
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    position: row.position,
    isActive: row.is_active === 1,
    updatedAt: row.updated_at,
  };
}

export class TabsRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  listAll(): PersistedTabRecord[] {
    const rows = this.db
      .prepare('SELECT id, title, url, position, is_active, updated_at FROM tabs ORDER BY position ASC, updated_at ASC')
      .all() as TabRow[];
    return rows.map(mapRow);
  }

  replaceAll(tabs: Array<{ id: string; title: string; url: string; isActive: boolean }>): PersistedTabRecord[] {
    const now = Date.now();
    const clearStmt = this.db.prepare('DELETE FROM tabs');
    const insertStmt = this.db.prepare(
      'INSERT INTO tabs (id, title, url, position, is_active, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    );

    const tx = this.db.transaction(() => {
      clearStmt.run();
      tabs.slice(0, 30).forEach((tab, index) => {
        insertStmt.run(
          tab.id.slice(0, 80),
          (tab.title || 'New Tab').slice(0, 240),
          (tab.url || '').slice(0, 4096),
          index,
          tab.isActive ? 1 : 0,
          now
        );
      });
    });

    tx();
    return this.listAll();
  }
}
