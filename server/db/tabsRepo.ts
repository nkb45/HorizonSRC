import type { InMemoryDatabase, TabRow } from './database.ts';

export interface PersistedTabRecord {
  id: string;
  title: string;
  url: string;
  position: number;
  isActive: boolean;
  updatedAt: number;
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
  private readonly db: InMemoryDatabase;

  constructor(db: InMemoryDatabase) {
    this.db = db;
  }

  listAll(): PersistedTabRecord[] {
    const rows = [...this.db.tabs].sort(
      (a, b) => a.position - b.position || a.updated_at - b.updated_at
    );
    return rows.map(mapRow);
  }

  replaceAll(
    tabs: Array<{ id: string; title: string; url: string; isActive: boolean }>
  ): PersistedTabRecord[] {
    const now = Date.now();
    this.db.tabs = tabs.slice(0, 30).map((tab, index) => ({
      id: tab.id.slice(0, 80),
      title: (tab.title || 'New Tab').slice(0, 240),
      url: (tab.url || '').slice(0, 4096),
      position: index,
      is_active: tab.isActive ? 1 : 0,
      updated_at: now,
    }));
    return this.listAll();
  }
}
