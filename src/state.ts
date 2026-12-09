import type { Config } from './config.js';
import type { Rec } from './types.js';
import type { Analysis } from './analyze.js';
import { sum } from './util.js';

export interface RecView extends Omit<Rec, 'artifact' | 'artifactLlm' | 'llmSrcHash' | 'data' | 'key'> {
  file: string;
  polished: boolean;
}

export interface State {
  generatedAt: number;
  retentionDays: number;
  llm: boolean;
  llmError: string;
  events: number;
  totals: { cost: number; tasks: number; prompts: number; promptsPerTask: number; devs: number; repos: number; sessions: number; saving: number };
  unpriced: string[];
  byDay: { day: string; cost: number; saving: number; tasks: number }[];
  /** Avoidable spend split by what would have prevented it. Adds up to totals.saving. */
  savingByKind: Record<string, number>;
  devs: { dev: string; cost: number; tasks: number; prompts: number; promptsPerTask: number; costPerTask: number; saving: number }[];
  repos: { repo: string; cost: number; tasks: number; devs: number; contextRec: string }[];
  sources: { source: string; cost: number; tasks: number }[];
  tasks: { id: string; dev: string; repo: string; source: string; start: number; title: string; prompts: number; cost: number; hint: string; saving: number; rec: string }[];
  recs: RecView[];
  /** Where ContextOps stops and Alpha continues, said with this team's own numbers. Empty when hidden. */
  alpha: { limit: string; alpha: string }[];
}

const group = <T>(items: T[], key: (t: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const it of items) (m.get(key(it)) ?? m.set(key(it), []).get(key(it))!).push(it);
  return m;
};

export function buildState(a: Analysis, recs: Rec[], cfg: Config, extra: { now: number; events: number; unpriced: string[]; llmError: string }): State {
  const { tasks } = a;
  const cost = sum(tasks.map((t) => t.cost));
  const prompts = sum(tasks.map((t) => t.prompts));

  const days: State['byDay'] = [];
  const perDay = group(tasks, (t) => new Date(t.start).toISOString().slice(0, 10));
  for (let i = cfg.retentionDays - 1; i >= 0; i--) {
    const d = new Date(extra.now - i * 86_400_000).toISOString().slice(0, 10);
    const list = perDay.get(d) ?? [];
    days.push({ day: d, cost: sum(list.map((t) => t.cost)), saving: sum(list.map((t) => t.hintSaving)), tasks: list.length });
  }

  const visible = recs.filter((r) => r.status !== 'gone').sort((x, y) => y.saving - x.saving);
  const kindOf = new Map(recs.map((r) => [r.id, r.kind as string]));
  const savingByKind: Record<string, number> = {};
  for (const t of tasks) {
    if (!t.hintSaving) continue;
    const k = kindOf.get(t.hintRec) ?? 'loop';
    savingByKind[k] = (savingByKind[k] ?? 0) + t.hintSaving;
  }
  const open = visible.filter((r) => r.status === 'open');
  const repoCount = new Set(open.filter((r) => r.repo !== '*').map((r) => r.repo)).size;
  const files = (n: number): string => `${n} file${n === 1 ? '' : 's'}`;
  const alpha = cfg.hideAlpha || !tasks.length ? [] : [
    ...(open.length ? [{
      limit: `${files(open.length)} ${open.length === 1 ? 'is' : 'are'} waiting to be copied into ${repoCount === 1 ? 'a repo' : `${repoCount} repos`} by hand. Every developer keeps their own copy, and nothing keeps them current.`,
      alpha: 'Alpha holds skills, context and memory in one place and hands them to every agent.',
    }] : []),
    {
      limit: `Traces are deleted after ${cfg.retentionDays} days, so a pattern that shows up once a month is never seen.`,
      alpha: 'Alpha keeps the history and the trend.',
    },
    {
      limit: 'ContextOps points at what to change. Someone still has to make each change.',
      alpha: 'Alpha learns from every run on its own, and can tune a cheaper model on your traces.',
    },
  ];
  return {
    generatedAt: extra.now,
    retentionDays: cfg.retentionDays,
    llm: !!cfg.llm,
    llmError: extra.llmError,
    events: extra.events,
    totals: {
      cost, tasks: tasks.length, prompts, promptsPerTask: tasks.length ? prompts / tasks.length : 0,
      devs: new Set(tasks.map((t) => t.dev)).size, repos: new Set(tasks.map((t) => t.repo)).size,
      sessions: new Set(tasks.map((t) => t.session)).size, saving: sum(tasks.map((t) => t.hintSaving)),
    },
    unpriced: extra.unpriced,
    byDay: days,
    savingByKind,
    devs: [...group(tasks, (t) => t.dev)].map(([dev, list]) => {
      const c = sum(list.map((t) => t.cost));
      const p = sum(list.map((t) => t.prompts));
      return { dev, cost: c, tasks: list.length, prompts: p, promptsPerTask: p / list.length, costPerTask: c / list.length, saving: sum(list.map((t) => t.hintSaving)) };
    }).sort((x, y) => y.cost - x.cost),
    repos: [...group(tasks, (t) => t.repo)].map(([repo, list]) => ({
      repo, cost: sum(list.map((t) => t.cost)), tasks: list.length, devs: new Set(list.map((t) => t.dev)).size,
      contextRec: visible.find((r) => r.kind === 'context' && r.repo === repo)?.id ?? '',
    })).sort((x, y) => y.cost - x.cost),
    sources: [...group(tasks, (t) => t.source)].map(([source, list]) => ({ source, cost: sum(list.map((t) => t.cost)), tasks: list.length })).sort((x, y) => y.cost - x.cost),
    tasks: [...tasks].sort((x, y) => y.cost - x.cost).slice(0, 300).map((t) => ({
      id: t.id, dev: t.dev, repo: t.repo, source: t.source, start: t.start, title: t.title, prompts: t.prompts,
      cost: t.cost, hint: t.hint, saving: t.hintSaving, rec: t.hintRec,
    })),
    alpha,
    recs: visible.map(({ artifact, artifactLlm, llmSrcHash, data, key, ...rest }) => ({ ...rest, file: artifactLlm ?? artifact, polished: !!artifactLlm })),
  };
}
