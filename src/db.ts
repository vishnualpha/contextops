import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Ev, Rec, SeenArtifact } from './types.js';

// node:sqlite ships with Node 22.5+ but still prints an "experimental" warning. Hide only that one.
const emit = process.emitWarning;
process.emitWarning = function (warning: any, ...rest: any[]) {
  if (String(warning?.message ?? warning).includes('SQLite')) return;
  return (emit as any).call(process, warning, ...rest);
} as typeof process.emitWarning;

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const EV_COLS = ['uid', 'ts', 'dev', 'source', 'session', 'repo', 'kind', 'model', 'in_tok', 'out_tok', 'cache_read', 'cache_write', 'cost', 'tool', 'target', 'ok', 'text', 'size'];

export class Store {
  private db: InstanceType<typeof DatabaseSync>;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS events (
        uid TEXT PRIMARY KEY, ts INTEGER NOT NULL, dev TEXT NOT NULL, source TEXT NOT NULL,
        session TEXT NOT NULL, repo TEXT NOT NULL, kind TEXT NOT NULL, model TEXT,
        in_tok INTEGER, out_tok INTEGER, cache_read INTEGER, cache_write INTEGER, cost REAL,
        tool TEXT, target TEXT, ok INTEGER, text TEXT, size INTEGER
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE TABLE IF NOT EXISTS recs (id TEXT PRIMARY KEY, status TEXT NOT NULL, body TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS seen (
        rec_id TEXT NOT NULL, dev TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (rec_id, dev)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS vecs (h TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID;
    `);
  }

  /** Insert events, ignoring ones we already have. Returns how many were new. */
  insertEvents(evs: Ev[]): number {
    if (!evs.length) return 0;
    const stmt = this.db.prepare(`INSERT OR IGNORE INTO events (${EV_COLS.join(',')}) VALUES (${EV_COLS.map(() => '?').join(',')})`);
    let added = 0;
    this.db.exec('BEGIN');
    try {
      for (const e of evs) {
        const r = stmt.run(
          e.uid, Math.round(e.ts), e.dev, e.source, e.session, e.repo, e.kind, e.model ?? null,
          e.inTok ?? null, e.outTok ?? null, e.cacheRead ?? null, e.cacheWrite ?? null, e.cost ?? null,
          e.tool ?? null, e.target ?? null, e.ok === undefined ? null : e.ok ? 1 : 0, e.text ?? null, e.size ?? null,
        );
        added += Number(r.changes);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return added;
  }

  eventsSince(ts: number): Ev[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE ts >= ? ORDER BY ts').all(ts) as any[];
    return rows.map((r) => ({
      uid: r.uid, ts: r.ts, dev: r.dev, source: r.source, session: r.session, repo: r.repo, kind: r.kind,
      model: r.model ?? undefined, inTok: r.in_tok ?? undefined, outTok: r.out_tok ?? undefined,
      cacheRead: r.cache_read ?? undefined, cacheWrite: r.cache_write ?? undefined, cost: r.cost,
      tool: r.tool ?? undefined, target: r.target ?? undefined, ok: r.ok === null ? undefined : r.ok === 1,
      text: r.text ?? undefined, size: r.size ?? undefined,
    }));
  }

  /** Drop traces older than the retention window. Recommendations and their baselines are kept. */
  purge(before: number): number {
    return Number(this.db.prepare('DELETE FROM events WHERE ts < ?').run(before).changes);
  }

  eventCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as any).n);
  }

  recs(): Rec[] {
    return (this.db.prepare('SELECT body FROM recs').all() as any[]).map((r) => JSON.parse(r.body) as Rec);
  }

  rec(id: string): Rec | null {
    const r = this.db.prepare('SELECT body FROM recs WHERE id = ?').get(id) as any;
    return r ? (JSON.parse(r.body) as Rec) : null;
  }

  saveRec(rec: Rec): void {
    this.db.prepare('INSERT INTO recs (id, status, body) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, body = excluded.body').run(rec.id, rec.status, JSON.stringify(rec));
  }

  /** Remember that a collector found a generated file inside a developer's repo. */
  markSeen(dev: string, artifacts: SeenArtifact[], ts: number): void {
    const stmt = this.db.prepare('INSERT OR IGNORE INTO seen (rec_id, dev, repo, path, ts) VALUES (?, ?, ?, ?, ?)');
    for (const a of artifacts) stmt.run(a.recId, dev, a.repo, a.path, ts);
  }

  seen(): { recId: string; dev: string; ts: number }[] {
    return (this.db.prepare('SELECT rec_id, dev, ts FROM seen ORDER BY ts').all() as any[]).map((r) => ({ recId: r.rec_id, dev: r.dev, ts: r.ts }));
  }

  /** Prompt embeddings, keyed by prompt text. */
  vectors(): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    for (const r of this.db.prepare('SELECT h, v FROM vecs').all() as any[]) {
      const b = r.v as Uint8Array;
      out.set(r.h, new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
    }
    return out;
  }

  saveVectors(items: [string, Float32Array][]): void {
    const stmt = this.db.prepare('INSERT OR REPLACE INTO vecs (h, v) VALUES (?, ?)');
    for (const [h, v] of items) stmt.run(h, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  }

  /** Forget embeddings of prompts whose traces have expired. */
  keepVectors(keep: Set<string>): void {
    const stmt = this.db.prepare('DELETE FROM vecs WHERE h = ?');
    for (const r of this.db.prepare('SELECT h FROM vecs').all() as any[]) if (!keep.has(r.h)) stmt.run(r.h);
  }

  meta(k: string): string | null {
    const r = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as any;
    return r ? r.v : null;
  }

  setMeta(k: string, v: string): void {
    this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  close(): void {
    this.db.close();
  }
}
