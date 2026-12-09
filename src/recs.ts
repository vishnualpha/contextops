import type { Store } from './db.js';
import type { Rec, RecStatus } from './types.js';
import { MIN_N, callsSkill, measure, skillUse, type Analysis } from './analyze.js';

const TRACKED: RecStatus[] = ['applied', 'verified', 'not_reduced'];

/**
 * Bring stored recommendations in line with the latest analysis:
 * - new findings are added with a baseline,
 * - open ones are refreshed (their baseline keeps moving until someone applies the fix),
 * - a skill that a trace shows being called is marked applied (everything else is marked by hand),
 * - applied ones are measured again on what happened since, and get a verdict,
 * - downloaded skills are checked against the traces: are agents calling them?
 */
export function syncRecs(store: Store, a: Analysis, now: number): Rec[] {
  const recs = new Map(store.recs().map((r) => [r.id, r]));
  const current = new Set<string>();

  for (const d of a.drafts) {
    current.add(d.id);
    const base = measure(d, a.turns, a.tasks);
    const old = recs.get(d.id);
    if (!old) {
      recs.set(d.id, {
        ...d, baseline: base.value, baselineN: base.n, status: 'open', created: now, lastSeen: now,
        appliedAt: null, appliedBy: null, appliedVia: null, after: null, afterN: null, artifactLlm: null, llmSrcHash: null,
      });
    } else if (old.status === 'open' || old.status === 'gone') {
      recs.set(d.id, { ...old, ...d, baseline: base.value, baselineN: base.n, status: 'open', lastSeen: now });
    } else {
      // Applied or dismissed: keep the frozen baseline and the file people already installed.
      recs.set(d.id, { ...old, title: d.title, summary: d.summary, saving: d.saving, evidence: d.evidence, lastSeen: now });
    }
  }
  for (const r of recs.values()) if (r.status === 'open' && !current.has(r.id)) r.status = 'gone';

  // A skill is applied the moment a trace shows it being called. No repo is read for this.
  for (const r of recs.values()) {
    if (r.kind !== 'skill' || (r.status !== 'open' && r.status !== 'gone')) continue;
    const first = a.turns.filter((t) => callsSkill(r, t)).sort((x, y) => x.start - y.start)[0];
    if (!first) continue;
    r.status = 'applied';
    r.appliedAt = first.start;
    r.appliedBy = first.dev;
    r.appliedVia = 'trace';
  }

  for (const r of recs.values()) {
    if (!TRACKED.includes(r.status) || r.appliedAt === null) continue;
    const since = r.appliedAt;
    const turns = a.turns.filter((t) => t.start >= since);
    const tasks = a.tasks.filter((t) => t.start >= since);
    // For a skill the traces say which asks used it, so the same period splits into work done
    // with it and work done without it. That rules out "everything got cheaper that week".
    // Anything else was marked by hand, and all we can do is compare with before.
    const split = r.kind === 'skill' && turns.some((t) => callsSkill(r, t));
    const m = measure(r, split ? turns.filter((t) => callsSkill(r, t)) : turns, tasks);
    const c = split ? measure(r, turns.filter((t) => !callsSkill(r, t)), tasks) : { value: 0, n: 0 };
    r.after = m.value;
    r.afterN = m.n;
    r.control = c.n ? c.value : null;
    r.controlN = c.n;
    if (m.n < MIN_N[r.kind]) {
      r.status = 'applied';
      r.basis = null;
    } else if (c.n >= MIN_N[r.kind]) {
      r.basis = 'control';
      r.status = m.value <= c.value * 0.9 ? 'verified' : 'not_reduced';
    } else {
      r.basis = 'before';
      r.status = m.value <= r.baseline * 0.9 ? 'verified' : 'not_reduced';
    }
  }

  // Downloaded but not called: the skill left ContextOps, asks it is meant for kept arriving,
  // and no trace shows it being used. Judged from traces only; no repo is read for this.
  for (const r of recs.values()) {
    if (r.kind !== 'skill') continue;
    if (!r.downloadedAt || r.status === 'dismissed' || r.status === 'gone') {
      r.usage = null;
      continue;
    }
    const since = r.downloadedAt;
    const u = skillUse(r, a.turns.filter((t) => t.start >= since));
    r.usage = { ...u, unused: u.asks >= MIN_N.skill && u.calls === 0 };
  }

  for (const r of recs.values()) store.saveRec(r);
  return [...recs.values()];
}

/** Remember the first time each of these files was handed out. */
export function markDownloaded(store: Store, ids: string[], now: number): number {
  let n = 0;
  for (const id of new Set(ids)) {
    const r = store.rec(id);
    if (!r || r.downloadedAt) continue;
    r.downloadedAt = now;
    store.saveRec(r);
    n++;
  }
  return n;
}

/** Manual change from the dashboard or CLI. */
export function setStatus(store: Store, id: string, status: 'open' | 'applied' | 'dismissed', by: string, now: number): Rec | null {
  const r = store.rec(id);
  if (!r) return null;
  r.status = status;
  if (status === 'applied') {
    r.appliedAt = now;
    r.appliedBy = by || 'dashboard';
    r.appliedVia = 'hand';
  } else {
    r.appliedAt = null;
    r.appliedBy = null;
    r.appliedVia = null;
    r.after = null;
    r.afterN = null;
    r.control = null;
    r.controlN = null;
    r.basis = null;
  }
  store.saveRec(r);
  return r;
}
