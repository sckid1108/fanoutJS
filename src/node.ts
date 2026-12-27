import { DatabaseSync } from "node:sqlite";
import type { Account, UsageStore } from "./engines/providers.js";
import type { RawEngineHit } from "./types.js";

/** Node-only. Share one absolute SQLite path among processes that use the same accounts. */
export class SqliteProviderUsage implements UsageStore {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS fanout_usage (account TEXT, month TEXT, used INTEGER NOT NULL, PRIMARY KEY(account,month)); CREATE TABLE IF NOT EXISTS fanout_pixabay (query TEXT PRIMARY KEY, expires INTEGER, hits TEXT);");
  }
  reserve(account: Account, month: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit <= 0) return false;
    return this.db.prepare("INSERT INTO fanout_usage VALUES(?,?,1) ON CONFLICT(account,month) DO UPDATE SET used=used+1 WHERE used < ?")
      .run(account, month, limit).changes === 1;
  }
  used(account: Account, month: string) {
    return Number(this.db.prepare("SELECT used FROM fanout_usage WHERE account=? AND month=?").get(account, month)?.used ?? 0);
  }
  getImages(key: string) {
    const row = this.db.prepare("SELECT hits FROM fanout_pixabay WHERE query=? AND expires>?").get(key, Date.now());
    return row ? JSON.parse(String(row.hits)) as RawEngineHit[] : undefined;
  }
  putImages(key: string, hits: RawEngineHit[]) {
    this.db.prepare("DELETE FROM fanout_pixabay WHERE expires<=?").run(Date.now());
    this.db.prepare("INSERT OR REPLACE INTO fanout_pixabay VALUES(?,?,?)").run(key, Date.now() + 86_400_000, JSON.stringify(hits));
  }
  close() { this.db.close(); }
}
