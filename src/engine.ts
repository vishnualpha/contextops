import path from 'node:path';
import type { Config } from './config.js';
import { Store } from './db.js';
import { Prices } from './prices.js';
import type { Ev, Rec, SeenArtifact } from './types.js';
import { analyze } from './analyze.js';
import { markDownloaded, syncRecs } from './recs.js';
import { buildState, type State } from './state.js';
import { embed, needsPolish, polish } from './llm.js';
import { DAY, hash } from './util.js';

const KINDS = new Set(['prompt', 'llm', 'tool', 'answer']);
const s = (v: unknown, max: number, fallback = ''): string => (typeof v === 'string' && v ? v.slice(0, max) : fallback);
const n = (v: unknown): number | undefined => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : undefined);

/** Holds the database and the latest analysis. Everything the server and CLI do goes through here. */
export class Engine {
  readonly store: Store;
  private state: State | null = null;
  private dirty = true;
  private polishing = false;
  /** Prompts seen in the last pass that have no embedding yet. */
  private toEmbed = new Map<string, string>();
  llmError = '';

  constructor(readonly cfg: Config, dbFile?: string) {
    this.store = new Store(dbFile ?? path.join(cfg.dataDir, 'contextops.db'));
  }

  /** Accept events from any source. Bad rows are dropped, not trusted. */
  ingest(dev: string, events: unknown[], artifacts: SeenArtifact[] = [], now = Date.now()): number {
    const floor = now - this.cfg.retentionDays * DAY;
    const clean: Ev[] = [];
    for (const raw of events) {
      const e = raw as Partial<Ev>;
      if (!e || typeof e !== 'object' || typeof e.uid !== 'string' || !KINDS.has(e.kind as string)) continue;
      if (typeof e.ts !== 'number' || !isFinite(e.ts) || e.ts < floor || e.ts > now + DAY) continue;
      clean.push({
        uid: e.uid.slice(0, 200), ts: e.ts, dev: s(e.dev, 120) || s(dev, 120, 'unknown'), source: s(e.source, 40, 'otel'),
        session: s(e.session, 200, 'unknown'), repo: s(e.repo, 200, 'unknown'), kind: e.kind as Ev['kind'],
        model: s(e.model, 120) || undefined, inTok: n(e.inTok), outTok: n(e.outTok), cacheRead: n(e.cacheRead), cacheWrite: n(e.cacheWrite),
        cost: typeof e.cost === 'number' && isFinite(e.cost) && e.cost >= 0 ? e.cost : null,
        tool: s(e.tool, 80) || undefined, target: s(e.target, 400) || undefined, ok: typeof e.ok === 'boolean' ? e.ok : undefined,
        text: s(e.text, 2000) || undefined, size: n(e.size),
      });
    }
    const added = this.store.insertEvents(clean);
    const seen = artifacts.filter((a) => a && typeof a.recId === 'string' && /^[a-f0-9]{12}$/.test(a.recId)).map((a) => ({ recId: a.recId, repo: s(a.repo, 200, 'unknown'), path: s(a.path, 300) }));
    if (seen.length) this.store.markSeen(s(dev, 120, 'unknown'), seen, now);
    if (added || seen.length) this.dirty = true;
    return added;
  }

  markDirty(): void {
    this.dirty = true;
  }

  /** Current picture. Re-analyses when new traces arrived or the last pass is over a minute old. */
  refresh(now = Date.now()): State {
    if (this.state && !this.dirty && now - this.state.generatedAt < 60_000) return this.state;
    const floor = now - this.cfg.retentionDays * DAY;
    this.store.purge(floor);
    const prices = new Prices(this.cfg.dataDir);
    const vectors = this.cfg.llm?.embedModel ? this.store.vectors() : undefined;
    const a = analyze(this.store.eventsSince(floor), prices, this.cfg.retentionDays, vectors);
    this.toEmbed.clear();
    if (vectors) {
      const live = new Set<string>();
      for (const t of a.turns) {
        if (!t.ph || t.tokens.length < 2) continue;
        live.add(t.ph);
        if (!vectors.has(t.ph)) this.toEmbed.set(t.ph, t.prompt.slice(0, 400));
      }
      if (vectors.size > live.size + 500) this.store.keepVectors(live);
    }
    const recs = syncRecs(this.store, a, now);
    this.state = buildState(a, recs, this.cfg, { now, events: this.store.eventCount(), unpriced: [...prices.unpriced].sort(), llmError: this.llmError });
    this.dirty = false;
    return this.state;
  }

  rec(id: string): Rec | null {
    return this.store.rec(id);
  }

  /** Files left ContextOps. From here the traces show whether a downloaded skill gets called. */
  downloaded(ids: string[], now = Date.now()): void {
    if (markDownloaded(this.store, ids, now)) this.dirty = true;
  }

  /**
   * With an embedding model configured, embed prompts that have no vector yet so the next pass
   * can group asks by meaning. Without one this does nothing and grouping uses shared words.
   */
  async embedSome(limit = 512): Promise<number> {
    const llm = this.cfg.llm;
    if (!llm?.embedModel || !this.toEmbed.size) return 0;
    const todo = [...this.toEmbed].slice(0, limit);
    let done = 0;
    try {
      for (let i = 0; i < todo.length; i += 64) {
        const batch = todo.slice(i, i + 64);
        const vecs = await embed(llm, batch.map(([, text]) => text));
        this.store.saveVectors(batch.map(([h], k) => [h, vecs[k]]));
        done += batch.length;
      }
      this.llmError = '';
    } catch (err) {
      this.llmError = String((err as Error).message ?? err).slice(0, 200);
    }
    if (done) this.dirty = true;
    return done;
  }

  /** Everything that happens on its own after traces arrive: analyse, embed, analyse again, polish. */
  async background(): Promise<void> {
    this.refresh();
    if (await this.embedSome()) this.refresh();
    if (await this.polishSome()) this.refresh();
  }

  /** With an LLM configured, rewrite a few generated files per pass. Without one this does nothing. */
  async polishSome(limit = 4): Promise<number> {
    const llm = this.cfg.llm;
    if (!llm || this.polishing) return 0;
    this.polishing = true;
    let done = 0;
    try {
      const todo = this.store.recs().filter(needsPolish).sort((a, b) => b.saving - a.saving).slice(0, limit);
      for (const rec of todo) {
        const src = hash(rec.artifact);
        try {
          const text = await polish(llm, rec);
          const fresh = this.store.rec(rec.id);
          if (!fresh || hash(fresh.artifact) !== src) continue;
          fresh.llmSrcHash = src;
          fresh.artifactLlm = text;
          this.store.saveRec(fresh);
          this.llmError = '';
          if (text) done++;
        } catch (err) {
          this.llmError = String((err as Error).message ?? err).slice(0, 200);
          break;
        }
      }
    } finally {
      this.polishing = false;
    }
    if (done) this.dirty = true;
    return done;
  }

  close(): void {
    this.store.close();
  }
}
