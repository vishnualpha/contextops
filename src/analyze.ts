import type { Ev, Rec, RecKind } from './types.js';
import type { Prices } from './prices.js';
import { isEdit, isRead } from './collect/common.js';
import { avg, clip, countBy, hash, sum, top, usd } from './util.js';

/* ---------------------------------------------------------------- turns and tasks */

export interface ToolCall {
  ts: number;
  tool: string;
  target: string;
  ok: boolean;
  text: string;
}

/** One prompt and everything the agent did until the next prompt. */
export interface Turn {
  id: string;
  dev: string;
  session: string;
  repo: string;
  source: string;
  start: number;
  end: number;
  hasPrompt: boolean;
  prompt: string;
  answer: string;
  cost: number;
  outTok: number;
  llm: { ts: number; cost: number }[];
  tools: ToolCall[];
  errors: number;
  model: string;
  tokens: string[];
  /** Key of the prompt text, used to look up its embedding when one exists. */
  ph: string;
  vec?: Float32Array;
}

/** A run of prompts in one session with no long break: what the developer was trying to get done. */
export interface Task {
  id: string;
  dev: string;
  repo: string;
  session: string;
  source: string;
  start: number;
  end: number;
  title: string;
  turns: Turn[];
  prompts: number;
  cost: number;
  edited: boolean;
  /** Spend before the first edit: the agent finding its way around. */
  orient: number;
  firstEdit: number;
  /** The part of that spend that went on opening files most sessions in the repo open anyway. */
  orientHot: number;
  hint: string;
  hintSaving: number;
  hintRec: string;
}

const TASK_GAP_MS = 30 * 60_000;

const STOP = new Set(
  `a an the and or but if then so to of in on at for with from by as is are was were be been it its this that these those i you we they he she my your our me us can could would should will shall may might must do does did done have has had not no yes please just also now let lets make sure need want like get got use using there here about into out up down over again more some any all each other than too very okay ok thanks thank hey hi claude codex cursor help try tell give show see look take one new`.split(/\s+/),
);

const stem = (w: string): string => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w);

/** Different words developers use for the same request. The first word of each group stands for all of them. */
const SYNONYMS: Record<string, string> = {};
for (const group of [
  'fix repair resolve solve correct patch',
  'add create implement build write introduce',
  'test spec',
  'run execute launch rerun',
  'explain describe clarify',
  'update change modify edit adjust tweak',
  'remove delete drop',
  'refactor cleanup simplify restructure tidy',
  'fail failure broken break red',
  'docs documentation readme',
  'upgrade bump',
]) {
  const [head, ...rest] = group.split(' ').map(stem);
  for (const w of [head, ...rest]) SYNONYMS[w] = head;
}

/** Reduce a prompt to the handful of words that say what is being asked. */
export function tokenize(text: string, originals?: Map<string, Map<string, number>>): string[] {
  const cleaned = text
    .slice(0, 400)
    .toLowerCase()
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\S*[/\\]\S+/g, (m) => (m.startsWith('/') && !m.slice(1).includes('/') ? m.slice(1) : ' '));
  const out: string[] = [];
  for (const w of cleaned.split(/[^a-z]+/)) {
    if (w.length < 3 || STOP.has(w)) continue;
    const s = SYNONYMS[stem(w)] ?? stem(w);
    if (originals) {
      const m = originals.get(s) ?? new Map<string, number>();
      m.set(w, (m.get(w) ?? 0) + 1);
      originals.set(s, m);
    }
    if (!out.includes(s)) out.push(s);
    if (out.length >= 30) break;
  }
  return out;
}

/** Stable key for a prompt's text. */
export const promptKey = (prompt: string): string => hash(prompt.slice(0, 400).toLowerCase().replace(/\s+/g, ' ').trim(), 16);

export function buildTurns(events: Ev[], prices: Prices, originals?: Map<string, Map<string, number>>): Turn[] {
  const groups = new Map<string, Ev[]>();
  for (const e of events) {
    const k = `${e.dev}\u0000${e.session}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
  }
  const turns: Turn[] = [];
  for (const evs of groups.values()) {
    evs.sort((a, b) => a.ts - b.ts || (a.kind === 'prompt' ? -1 : b.kind === 'prompt' ? 1 : 0));
    let cur: Turn | null = null;
    let modelCost = new Map<string, number>();
    const open = (e: Ev, hasPrompt: boolean): Turn => {
      const prompt = hasPrompt ? (e.text ?? '') : '';
      const t: Turn = {
        id: hash(e.uid), dev: e.dev, session: e.session, repo: e.repo, source: e.source, start: e.ts, end: e.ts,
        hasPrompt, prompt, answer: '', cost: 0, outTok: 0, llm: [], tools: [], errors: 0, model: '', tokens: tokenize(prompt, originals),
        ph: prompt.trim() ? promptKey(prompt) : '',
      };
      modelCost = new Map();
      turns.push(t);
      return t;
    };
    for (const e of evs) {
      if (e.kind === 'prompt') {
        cur = open(e, true);
        continue;
      }
      if (!cur) cur = open(e, false);
      cur.end = Math.max(cur.end, e.ts);
      if (e.kind === 'llm') {
        const c = prices.cost(e);
        cur.cost += c;
        cur.outTok += e.outTok ?? 0;
        cur.llm.push({ ts: e.ts, cost: c });
        if (e.model) {
          modelCost.set(e.model, (modelCost.get(e.model) ?? 0) + c + 1e-9);
          cur.model = top(modelCost, 1)[0][0];
        }
      } else if (e.kind === 'tool') {
        const ok = e.ok !== false;
        cur.tools.push({ ts: e.ts, tool: e.tool ?? 'tool', target: e.target ?? '', ok, text: e.text ?? '' });
        if (!ok) cur.errors++;
      } else if (e.kind === 'answer') {
        cur.answer = e.text ?? '';
      }
    }
  }
  return turns;
}

export function buildTasks(turns: Turn[]): Task[] {
  const tasks: Task[] = [];
  let cur: Task | null = null;
  let prev: Turn | null = null;
  for (const t of turns) {
    const same: boolean = !!prev && !!cur && prev.dev === t.dev && prev.session === t.session && t.start - prev.end <= TASK_GAP_MS;
    if (!same || !cur) {
      cur = {
        id: t.id, dev: t.dev, repo: t.repo, session: t.session, source: t.source, start: t.start, end: t.end,
        title: '', turns: [], prompts: 0, cost: 0, edited: false, orient: 0, firstEdit: Infinity, orientHot: 0, hint: '', hintSaving: 0, hintRec: '',
      };
      tasks.push(cur);
    }
    cur.turns.push(t);
    cur.end = Math.max(cur.end, t.end);
    cur.cost += t.cost;
    if (t.hasPrompt) cur.prompts++;
    prev = t;
  }
  for (const task of tasks) {
    const first = task.turns.find((t) => t.prompt.trim());
    task.title = first ? clip(first.prompt.split('\n').find((l) => l.trim()) ?? '', 90) : '(prompt text not shared)';
    const firstEdit = Math.min(...task.turns.flatMap((t) => t.tools.filter((c) => isEdit(c.tool)).map((c) => c.ts)), Infinity);
    task.edited = isFinite(firstEdit);
    task.firstEdit = firstEdit;
    if (task.edited) task.orient = sum(task.turns.flatMap((t) => t.llm.filter((l) => l.ts < firstEdit).map((l) => l.cost)));
  }
  return tasks;
}

/* ---------------------------------------------------------------- small helpers */

const TRIVIAL_CMD = /^(ls|cd|cat|echo|pwd|head|tail|grep|rg|find|sed|awk|mkdir|wc|which|sleep|true|touch|git (status|diff|log|add|show|branch))\b/;

/** "cd api && FOO=1 npm run test:unit -- --watch" -> "npm run test:unit" */
export function normCmd(command: string): string {
  let c = (command.split('\n')[0] ?? '').trim();
  c = c.replace(/^(cd\s+\S+\s*(&&|;)\s*)+/, '').replace(/^(\w+=\S+\s+)+/, '');
  const parts = c.split(/\s+/).filter(Boolean);
  const keep: string[] = [];
  for (const p of parts) {
    if (keep.length && (/^[-|&;<>("'$`]/.test(p) || p.length > 40)) break;
    keep.push(p);
    if (keep.length >= 3) break;
  }
  return keep.join(' ');
}

const DECLINED = /user (doesn't|does not) want|user rejected|rejected by user|interrupted by (the )?user|request interrupted|permission denied by|hook (blocked|denied)/i;

/** One stable line for an error, with the parts that change every time removed. */
export function normErr(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !/^(exit code|process exited with code):? ?\d+$/i.test(l));
  const line = lines.find((l) => /error|not found|cannot|can't|failed|denied|no such|missing|invalid|unknown|unable|timed? ?out|refused|exception/i.test(l)) ?? lines[0] ?? '';
  return clip(
    line
      .replace(/(["'`]).{0,80}?\1/g, '"…"')
      .replace(/(?:[A-Za-z]:)?[\\/][\w.@\\/+-]+/g, '<path>')
      .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b/gi, '<id>')
      .replace(/\d+/g, 'N'),
    110,
  );
}

/**
 * How alike a prompt and a group are: shared words over the smaller side, needing at least two
 * shared words. "add an endpoint for refunds" and "add an endpoint for gift cards" should match
 * even though each carries its own nouns.
 */
const jaccard = (a: string[], b: Set<string>): number => {
  if (!a.length || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter < 2 ? 0 : inter / Math.min(a.length, b.size);
};

/** What the cheapest quarter of runs cost on average: the level a shared skill aims every run at. */
const bestQuarter = (costs: number[]): number => avg([...costs].sort((x, y) => x - y).slice(0, Math.max(1, Math.ceil(costs.length / 4))));

const code = (s: string): string => '`' + s.replace(/`/g, "'") + '`';
const day = (ts: number): string => new Date(ts).toISOString().slice(5, 10);
const people = (n: number): string => `${n} developer${n === 1 ? '' : 's'}`;

/* ---------------------------------------------------------------- drafts */

export interface Draft {
  id: string;
  kind: RecKind;
  repo: string;
  key: string;
  title: string;
  summary: string;
  saving: number;
  metricName: string;
  evidence: string[];
  data: Record<string, unknown>;
  artifact: string;
  artifactPath: string;
}

interface Cluster {
  members: Turn[];
  freq: Map<string, number>;
  core: Set<string>;
  /** Sum of member embeddings, when embeddings are available. */
  vec?: Float32Array;
}

const SIM = 0.6;
/** Cosine similarity at which two prompts count as the same ask. Depends on the embedding model. */
export const EMBED_SIM = Number(process.env.CONTEXTOPS_EMBED_THRESHOLD) || 0.72;

export function cosine(a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined): number {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Group prompts that ask for the same thing. Shared words always work. When prompt embeddings
 * are available they are used as well, so differently worded asks land in the same group.
 */
function clusterPrompts(turns: Turn[]): Cluster[] {
  const clusters: Cluster[] = [];
  for (const t of turns) {
    if (t.tokens.length < 2) continue;
    let best: Cluster | null = null;
    let bestScore = 0;
    for (const c of clusters) {
      const words = jaccard(t.tokens, c.core);
      const meaning = cosine(t.vec, c.vec);
      if (words < SIM && meaning < EMBED_SIM) continue;
      const score = Math.max(words, meaning);
      if (score > bestScore) {
        best = c;
        bestScore = score;
      }
    }
    if (!best) {
      clusters.push({ members: [t], freq: new Map(t.tokens.map((k) => [k, 1])), core: new Set(t.tokens), vec: t.vec ? Float32Array.from(t.vec) : undefined });
      continue;
    }
    best.members.push(t);
    for (const k of t.tokens) best.freq.set(k, (best.freq.get(k) ?? 0) + 1);
    if (t.vec) {
      if (!best.vec) best.vec = Float32Array.from(t.vec);
      else if (best.vec.length === t.vec.length) for (let i = 0; i < t.vec.length; i++) best.vec[i] += t.vec[i];
    }
    // Words most members share. A strict majority, so one member's own nouns do not narrow the group.
    const core = [...best.freq].filter(([, n]) => n > best!.members.length / 2).map(([k]) => k);
    best.core = new Set(core.length ? core : best.members[0].tokens);
  }
  return clusters.filter((c) => c.members.length >= 3 && new Set(c.members.map((m) => m.session)).size >= 2);
}

function scopeOf(members: { repo: string }[]): string {
  const [[repo, n]] = top(countBy(members, (m) => m.repo), 1);
  return n >= members.length * 0.7 ? repo : '*';
}

/** Collapse a tool sequence into a short list of readable steps. */
function steps(tools: ToolCall[]): string[] {
  const out: string[] = [];
  let reads: string[] = [];
  const flush = () => {
    if (reads.length) out.push(`Read ${reads.slice(0, 4).map(code).join(', ')}${reads.length > 4 ? ` and ${reads.length - 4} more` : ''}`);
    reads = [];
  };
  for (const c of tools) {
    if (!c.ok) continue;
    if (isRead(c.tool)) {
      if (c.target && !reads.includes(c.target)) reads.push(c.target);
      continue;
    }
    flush();
    let line = '';
    if (isEdit(c.tool)) line = `Edit ${code(c.target)}`;
    else if (c.tool === 'Bash') line = `Run ${code(clip(c.target, 100))}`;
    else if (/^(Grep|Glob|Search)/i.test(c.tool)) line = `Search for ${code(clip(c.target, 60))}`;
    else if (/^(TodoWrite|TaskCreate|TaskUpdate|ExitPlanMode)$/.test(c.tool)) continue;
    else line = `${c.tool}${c.target ? ' ' + code(clip(c.target, 60)) : ''}`;
    if (out[out.length - 1] !== line) out.push(line);
    if (out.length >= 12) break;
  }
  flush();
  return out.slice(0, 12);
}

function representative(c: Cluster): Turn {
  return [...c.members].sort((a, b) => jaccard(b.tokens, c.core) - jaccard(a.tokens, c.core) || a.prompt.length - b.prompt.length)[0];
}

function slugOf(c: Cluster, originals: Map<string, Map<string, number>>): string {
  return top(c.freq, 4)
    .map(([s]) => top(originals.get(s) ?? new Map([[s, 1]]), 1)[0][0])
    .join('-');
}

const isQuestion = (c: Cluster): boolean => c.members.filter((m) => m.answer && !m.tools.some((t) => isEdit(t.tool) || t.tool === 'Bash')).length >= c.members.length * 0.7;

function skillDraft(c: Cluster, originals: Map<string, Map<string, number>>, days: number): Draft {
  const repo = scopeOf(c.members);
  const key = [...top(c.freq, 4).map(([s]) => s)].sort().join('-');
  const id = hash(`skill|${repo}|${key}`);
  const slug = slugOf(c, originals);
  const costs = c.members.map((m) => m.cost);
  const target = bestQuarter(costs);
  const devs = new Set(c.members.map((m) => m.dev)).size;
  const rep = representative(c);
  const withTools = c.members.filter((m) => m.tools.length);
  const best = [...(withTools.filter((m) => !m.errors).length ? withTools.filter((m) => !m.errors) : withTools.length ? withTools : c.members)].sort((a, b) => a.cost - b.cost)[0];

  const files = top(countBy(c.members.flatMap((m) => [...new Set(m.tools.filter((t) => (isRead(t.tool) || isEdit(t.tool)) && t.target).map((t) => t.target))]), (f) => f), 6).filter(([, n]) => n >= 2);
  const cmds = top(countBy(c.members.flatMap((m) => [...new Set(m.tools.filter((t) => t.tool === 'Bash' && t.ok).map((t) => normCmd(t.target)).filter((x) => x && !TRIVIAL_CMD.test(x)))]), (x) => x), 5).filter(([, n]) => n >= 2);
  const fails = top(countBy(c.members.flatMap((m) => m.tools.filter((t) => !t.ok && !DECLINED.test(t.text)).map((t) => `${t.tool === 'Bash' ? normCmd(t.target) : t.tool + ' ' + t.target}\u0000${normErr(t.text)}`)), (x) => x), 3).filter(([, n]) => n >= 2);
  const examples = [...new Set(c.members.map((m) => clip(m.prompt, 120)))].slice(0, 3);
  const how = steps(best.tools);

  const md = [
    '---',
    `name: ${slug}`,
    `description: Use when asked to ${clip(rep.prompt, 140).replace(/[\n:]/g, ' ')}. Covers the steps, files and commands that worked for this team.`,
    '---',
    `<!-- contextops:rec=${id} -->`,
    '',
    `# ${slug.replace(/-/g, ' ')}`,
    '',
    '## When to use',
    `This was asked ${c.members.length} times by ${people(devs)} in the last ${days} days, for example:`,
    ...examples.map((e) => `- "${e}"`),
    '',
    '## Steps that worked',
    how.length ? 'Taken from the cheapest run that finished without errors.' : 'No tool steps were recorded for this ask.',
    ...how.map((s, i) => `${i + 1}. ${s}`),
    ...(files.length ? ['', '## Files usually involved', ...files.map(([f, n]) => `- ${code(f)} (${n} of ${c.members.length} runs)`)] : []),
    ...(cmds.length ? ['', '## Commands that work', ...cmds.map(([x]) => `- ${code(x)}`)] : []),
    ...(fails.length ? ['', '## Avoid', ...fails.map(([f, n]) => `- ${code(f.split('\u0000')[0])} failed ${n} times: ${f.split('\u0000')[1]}`)] : []),
    '',
  ].join('\n');

  return {
    id, kind: 'skill', repo, key,
    title: `"${clip(rep.prompt, 70)}"`,
    summary: `Asked ${c.members.length} times by ${people(devs)}. An average run cost ${usd(avg(costs))}; the best runs cost ${usd(target)}. A shared skill makes every run go like the best ones.`,
    saving: sum(costs.map((x) => Math.max(0, x - target))),
    metricName: 'average cost per run',
    evidence: c.members.slice(-5).map((m) => `${m.dev} · ${day(m.start)} · ${usd(m.cost)} · "${clip(m.prompt, 80)}"`),
    data: { core: [...c.core], slug, ...(c.vec ? { vec: Array.from(c.vec, (x) => Math.round((x / c.members.length) * 1e4) / 1e4) } : {}) },
    artifact: md,
    artifactPath: `.claude/skills/${slug}/SKILL.md`,
  };
}

function issueDrafts(turns: Turn[]): Draft[] {
  type Occ = { turn: Turn; idx: number; cmd: string; err: string };
  const bySig = new Map<string, Occ[]>();
  for (const turn of turns) {
    turn.tools.forEach((c, idx) => {
      if (c.ok || !c.text || DECLINED.test(c.text)) return;
      const cmd = c.tool === 'Bash' ? normCmd(c.target) : c.tool;
      const err = normErr(c.text);
      if (!err) return;
      const sig = `${turn.repo}\u0000${cmd}\u0000${err}`;
      (bySig.get(sig) ?? bySig.set(sig, []).get(sig)!).push({ turn, idx, cmd, err });
    });
  }
  const drafts: Draft[] = [];
  for (const [sig, occ] of bySig) {
    const sessions = new Set(occ.map((o) => o.turn.session)).size;
    if (occ.length < 3 || sessions < 2) continue;
    const { turn: t0, cmd, err } = occ[0];
    const repo = t0.repo;
    // What did the agent do right after that worked? Same tool, different target, within a few steps.
    const next = new Map<string, number>();
    for (const o of occ) {
      const failed = o.turn.tools[o.idx];
      const fix = o.turn.tools.slice(o.idx + 1, o.idx + 5).find((c) => c.ok && c.tool === failed.tool && c.target && c.target !== failed.target);
      if (fix) {
        const k = failed.tool === 'Bash' ? normCmd(fix.target) : fix.target;
        if (k && k !== cmd) next.set(k, (next.get(k) ?? 0) + 1);
      }
    }
    const best = top(next, 1)[0];
    const fix = best && (best[1] >= 2 || best[1] >= occ.length * 0.4) ? best[0] : '';
    const devs = new Set(occ.map((o) => o.turn.dev)).size;
    const id = hash(`issue|${sig}`);
    const what = t0.tools[occ[0].idx].tool === 'Bash' ? `Running ${code(cmd)}` : `${cmd} calls`;
    drafts.push({
      id, kind: 'issue', repo, key: sig,
      title: `${what} keeps failing: ${err}`,
      summary: `Happened ${occ.length} times in ${sessions} sessions (${people(devs)}). ${fix ? `What worked right after: ${code(fix)}.` : 'No working alternative has shown up in the traces yet.'}`,
      saving: sum(occ.map((o) => o.turn.cost / Math.max(1, o.turn.llm.length))),
      metricName: 'failures per 100 tool calls',
      evidence: occ.slice(-5).map((o) => `${o.turn.dev} · ${day(o.turn.start)} · ${code(clip(o.turn.tools[o.idx].target, 70))}`),
      data: { cmd, err, fix },
      artifact: [
        `<!-- contextops:rec=${id} -->`,
        `## Known pitfall: ${cmd}`,
        `- **When:** ${what.toLowerCase()} in this repo`,
        `- **Error:** ${err}`,
        fix ? `- **Do this instead:** ${code(fix)}` : '- **Do this instead:** no known fix yet. Do not retry the same call; read the error and ask if unsure.',
        '',
      ].join('\n'),
      artifactPath: 'CLAUDE.md',
    });
  }
  return drafts;
}

/** A turn where the agent kept doing the same thing. Returns what it repeated and how often. */
export function loopIn(turn: Turn): { what: string; repeats: number } | null {
  const name = (c: ToolCall): string => `${c.tool === 'Bash' ? '' : c.tool + ' '}${c.target}`;
  // Re-running tests between edits is normal work. A loop is the same call failing again and
  // again, the same file being read over and over, or a streak of failures of any kind.
  const failed = top(countBy(turn.tools.filter((c) => !c.ok && c.target), name), 1)[0];
  if (failed && failed[1] >= 3) return { what: clip(failed[0], 80), repeats: failed[1] };
  const reread = top(countBy(turn.tools.filter((c) => isRead(c.tool) && c.target), name), 1)[0];
  if (reread && reread[1] >= 4) return { what: clip(reread[0], 80), repeats: reread[1] };
  let run = 0;
  let longest = 0;
  for (const c of turn.tools) {
    run = c.ok ? 0 : run + 1;
    longest = Math.max(longest, run);
  }
  return longest >= 4 ? { what: 'failed calls in a row', repeats: longest } : null;
}

const loopWaste = (t: Turn, repeats: number): number => Math.min(t.cost * 0.8, (repeats - 2) * (t.cost / Math.max(1, t.llm.length)));

function loopDrafts(turns: Turn[]): Draft[] {
  const byRepo = new Map<string, { turn: Turn; what: string; repeats: number }[]>();
  for (const t of turns) {
    const l = loopIn(t);
    if (l) (byRepo.get(t.repo) ?? byRepo.set(t.repo, []).get(t.repo)!).push({ turn: t, ...l });
  }
  const drafts: Draft[] = [];
  for (const [repo, loops] of byRepo) {
    if (loops.length < 2) continue;
    const id = hash(`loop|${repo}`);
    const common = top(countBy(loops.filter((l) => l.what !== 'failed calls in a row'), (l) => l.what), 4);
    drafts.push({
      id, kind: 'loop', repo, key: 'loop',
      title: `Agents got stuck on the same step in ${loops.length} prompts`,
      summary: `In ${repo}, the agent kept retrying a call that had already failed, or re-read the same file, without changing approach. Worst case: ${code(loops.sort((a, b) => b.repeats - a.repeats)[0].what)} ×${loops[0].repeats}.`,
      saving: sum(loops.map((l) => loopWaste(l.turn, l.repeats))),
      metricName: 'stuck prompts per 100 prompts',
      evidence: loops.slice(0, 5).map((l) => `${l.turn.dev} · ${day(l.turn.start)} · ${code(l.what)} ×${l.repeats}`),
      data: {},
      artifact: [
        `<!-- contextops:rec=${id} -->`,
        '## When a step keeps failing',
        '- If the same command or edit fails twice, stop. Read the full error before trying again.',
        '- Do not re-run an unchanged command hoping for a different result. Change something or ask.',
        ...(common.length ? ['- Steps agents have looped on in this repo:', ...common.map(([w, n]) => `  - ${code(w)} (${n} times)`)] : []),
        '',
      ].join('\n'),
      artifactPath: 'CLAUDE.md',
    });
  }
  return drafts;
}

/** A small ask: little output, hardly any tool use, nothing run, nothing went wrong. */
export const isSimple = (t: Turn): boolean => t.cost > 0 && t.tools.length <= 3 && t.outTok <= 2000 && t.errors === 0 && t.llm.length <= 4 && !t.tools.some((c) => c.tool === 'Bash');

function routingDrafts(turns: Turn[], prices: Prices): Draft[] {
  const groups = new Map<string, Turn[]>();
  for (const t of turns) {
    if (!isSimple(t) || !t.model || !prices.cheaper(t.model)) continue;
    const k = `${t.repo}\u0000${t.model}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(t);
  }
  const drafts: Draft[] = [];
  for (const [k, list] of groups) {
    if (list.length < 3) continue;
    const [repo, model] = k.split('\u0000');
    const alt = prices.cheaper(model)!;
    const spent = sum(list.map((t) => t.cost));
    const id = hash(`routing|${k}`);
    const samples = [...new Set(list.filter((t) => t.prompt).map((t) => clip(t.prompt, 90)))].slice(0, 4);
    drafts.push({
      id, kind: 'routing', repo, key: model,
      title: `${list.length} small asks ran on ${model}`,
      summary: `These needed little output and almost no tool use, and cost ${usd(spent)} in total. A ${alt.model}-class model costs about ${Math.round((1 - alt.ratio) * 100)}% less for work like this.`,
      saving: spent * (1 - alt.ratio),
      metricName: `% of small asks on ${model}`,
      evidence: list.slice(-5).map((t) => `${t.dev} · ${day(t.start)} · ${usd(t.cost)} · "${clip(t.prompt || '(prompt not shared)', 70)}"`),
      data: { model, cheaper: alt.model },
      artifact: [
        `<!-- contextops:rec=${id} -->`,
        '## Model routing',
        `- Use a cheaper model (${alt.model} class) for small asks: quick questions, one-line changes, renames, explaining a file.`,
        ...(samples.length ? ['- Recent asks that did not need the expensive model:', ...samples.map((s) => `  - "${s}"`)] : []),
        `- Keep ${model} for multi-file changes, debugging and design work.`,
        '- How: `/model` in Claude Code, `/model` or `-m` in Codex, the model picker in Cursor.',
        '',
      ].join('\n'),
      artifactPath: 'CLAUDE.md',
    });
  }
  return drafts;
}

type ReadStat = { sessions: Set<string>; devs: Set<string> };

/** Files most sessions in a repo open: read in 3 or more sessions, or by 2 or more developers. */
function hotFiles(mine: Turn[]): [string, ReadStat][] {
  const reads = new Map<string, ReadStat>();
  for (const t of mine) {
    for (const c of t.tools) {
      if (!isRead(c.tool) || !c.target || !c.ok) continue;
      const r = reads.get(c.target) ?? reads.set(c.target, { sessions: new Set(), devs: new Set() }).get(c.target)!;
      r.sessions.add(t.session);
      r.devs.add(t.dev);
    }
  }
  return [...reads].filter(([, r]) => r.sessions.size >= 3 || (r.sessions.size >= 2 && r.devs.size >= 2)).sort((a, b) => b[1].sessions.size - a[1].sessions.size).slice(0, 12);
}

/**
 * How much of each task's pre-edit spend went on re-opening those files: the share of pre-edit
 * tool calls that were reads of a hot file, times the pre-edit spend. Measured, not assumed.
 */
function measureReExploring(turns: Turn[], tasks: Task[]): void {
  const hot = new Map<string, Set<string>>();
  for (const repo of new Set(turns.map((t) => t.repo))) hot.set(repo, new Set(hotFiles(turns.filter((t) => t.repo === repo)).map(([f]) => f)));
  for (const task of tasks) {
    if (!task.edited || !task.orient) continue;
    const before = task.turns.flatMap((t) => t.tools.filter((c) => c.ts < task.firstEdit));
    const again = before.filter((c) => isRead(c.tool) && hot.get(task.repo)?.has(c.target));
    task.orientHot = before.length ? task.orient * (again.length / before.length) : 0;
  }
}

function contextDrafts(turns: Turn[], tasks: Task[], issues: Draft[], questions: Cluster[], skills: Draft[], days: number): Draft[] {
  const drafts: Draft[] = [];
  const repos = new Set(turns.map((t) => t.repo));
  for (const repo of repos) {
    if (repo === 'unknown' || repo === 'cursor') continue;
    const mine = turns.filter((t) => t.repo === repo);
    const sessions = new Set(mine.map((t) => t.session));
    const devs = new Set(mine.map((t) => t.dev));

    const cmds = new Map<string, { ok: number; fail: number }>();
    for (const t of mine) {
      for (const c of t.tools) {
        if (c.tool !== 'Bash') continue;
        const k = normCmd(c.target);
        if (!k || TRIVIAL_CMD.test(k)) continue;
        const r = cmds.get(k) ?? cmds.set(k, { ok: 0, fail: 0 }).get(k)!;
        if (c.ok) r.ok++;
        else r.fail++;
      }
    }
    const hot = hotFiles(mine);
    const used = [...cmds].filter(([, r]) => r.ok + r.fail >= 3).sort((a, b) => b[1].ok + b[1].fail - (a[1].ok + a[1].fail)).slice(0, 8);
    const pitfalls = issues.filter((d) => d.repo === repo);
    const faq = questions.filter((c) => scopeOf(c.members) === repo);
    const local = skills.filter((s) => s.repo === repo);
    if (hot.length < 2 && used.length < 2 && !pitfalls.length && !faq.length) continue;

    const edited = tasks.filter((t) => t.repo === repo && t.edited);
    const orient = sum(edited.map((t) => t.orient));
    const again = sum(edited.map((t) => t.orientHot));
    const id = hash(`context|${repo}`);
    const md = [
      `<!-- contextops:rec=${id} -->`,
      `# Working context for ${repo}`,
      '',
      `Generated by ContextOps from ${sessions.size} agent sessions by ${people(devs.size)} over the last ${days} days. Read this before exploring the repo, then open only what the task needs.`,
      ...(hot.length ? ['', '## Start here', 'These files get opened in most sessions.', ...hot.map(([f, r]) => `- ${code(f)} — read in ${r.sessions.size} of ${sessions.size} sessions`)] : []),
      ...(used.length
        ? ['', '## Commands the team uses', ...used.map(([k, r]) => `- ${code(k)} — used ${r.ok + r.fail} times${r.fail > r.ok ? `, fails most of the time (${r.fail} of ${r.ok + r.fail}); see pitfalls` : r.fail ? `, failed ${r.fail} times` : ''}`)]
        : []),
      ...(pitfalls.length
        ? ['', '## Known pitfalls', ...pitfalls.map((d) => `- ${code(String(d.data.cmd))}: ${d.data.err}. ${d.data.fix ? `Use ${code(String(d.data.fix))} instead.` : 'No known fix yet; do not retry blindly.'}`)]
        : []),
      ...(faq.length
        ? ['', '## Questions people keep asking', ...faq.flatMap((c) => {
            const latest = [...c.members].filter((m) => m.answer).sort((a, b) => b.start - a.start)[0];
            return ['', `### ${clip(representative(c).prompt, 100)}`, `Asked ${c.members.length} times. Latest answer:`, '', clip(latest?.answer ?? '', 700)];
          })]
        : []),
      ...(local.length ? ['', '## Skills for repeated work', ...local.map((s) => `- ${code(String(s.data.slug))} — ${s.title}`)] : []),
      '',
    ].join('\n');

    drafts.push({
      id, kind: 'context', repo, key: 'context',
      title: `Repo context file for ${repo}`,
      summary: `${hot.length} files are re-read across sessions${faq.length ? `, ${faq.length} question${faq.length === 1 ? ' keeps' : 's keep'} coming back` : ''}. Agents spent ${usd(orient)} finding their way around before the first edit, and ${usd(again)} of that went on opening those same files again. That part is what a context file replaces.`,
      saving: again,
      metricName: 'average spend before the first edit',
      evidence: hot.slice(0, 5).map(([f, r]) => `${code(f)} · ${r.sessions.size} sessions · ${people(r.devs.size)}`),
      data: {},
      artifact: md,
      artifactPath: 'CONTEXTOPS.md',
    });
  }
  return drafts;
}

/* ---------------------------------------------------------------- measuring a recommendation */

/** Fewest samples needed after a fix is applied before we say whether it worked. */
export const MIN_N: Record<RecKind, number> = { skill: 3, issue: 20, loop: 5, routing: 3, context: 3 };

/**
 * The number a recommendation is judged by, computed over any set of turns and tasks. Called on
 * everything to set the baseline, and again on only what happened after the fix was applied.
 */
export function measure(rec: Pick<Rec, 'kind' | 'repo' | 'data'>, turns: Turn[], tasks: Task[]): { value: number; n: number } {
  const inRepo = rec.repo === '*' ? turns : turns.filter((t) => t.repo === rec.repo);
  switch (rec.kind) {
    case 'skill': {
      const core = new Set((rec.data.core as string[]) ?? []);
      const slug = String(rec.data.slug ?? '');
      const vec = rec.data.vec as number[] | undefined;
      const hits = inRepo.filter((t) => jaccard(t.tokens, core) >= SIM || (!!vec && cosine(t.vec, vec) >= EMBED_SIM) || t.prompt.startsWith('/' + slug) || t.tools.some((c) => c.tool === 'Skill' && c.target === slug));
      return { value: avg(hits.map((t) => t.cost)), n: hits.length };
    }
    case 'issue': {
      const calls = inRepo.flatMap((t) => t.tools);
      const hits = calls.filter((c) => !c.ok && (c.tool === 'Bash' ? normCmd(c.target) : c.tool) === rec.data.cmd && normErr(c.text) === rec.data.err);
      return { value: calls.length ? (hits.length / calls.length) * 100 : 0, n: calls.length };
    }
    case 'loop':
      return { value: inRepo.length ? (inRepo.filter((t) => loopIn(t)).length / inRepo.length) * 100 : 0, n: inRepo.length };
    case 'routing': {
      const simple = inRepo.filter(isSimple);
      return { value: simple.length ? (simple.filter((t) => t.model === rec.data.model).length / simple.length) * 100 : 0, n: simple.length };
    }
    case 'context': {
      const edited = tasks.filter((t) => t.repo === rec.repo && t.edited);
      return { value: avg(edited.map((t) => t.orient)), n: edited.length };
    }
  }
}

/** Agents whose traces record a skill being called. Others cannot tell us either way. */
const SHOWS_SKILL_CALLS = new Set(['claude-code']);

/**
 * For one skill: the asks it is meant for, and how many of them called it. Only looks at agents
 * whose traces show skill calls, so a quiet trace is never mistaken for an unused skill.
 */
/** A trace shows this turn calling the skill: the Skill tool, or the ask typed as /name. */
export function callsSkill(rec: Pick<Rec, 'repo' | 'data'>, t: Turn): boolean {
  const slug = String(rec.data.slug ?? '');
  if (!slug || !SHOWS_SKILL_CALLS.has(t.source) || (rec.repo !== '*' && t.repo !== rec.repo)) return false;
  return t.prompt.startsWith('/' + slug) || t.tools.some((c) => c.tool === 'Skill' && c.target === slug);
}

export function skillUse(rec: Pick<Rec, 'repo' | 'data'>, turns: Turn[]): { asks: number; calls: number } {
  const core = new Set((rec.data.core as string[]) ?? []);
  const vec = rec.data.vec as number[] | undefined;
  let asks = 0;
  let calls = 0;
  for (const t of turns) {
    if (!SHOWS_SKILL_CALLS.has(t.source) || (rec.repo !== '*' && t.repo !== rec.repo)) continue;
    const called = callsSkill(rec, t);
    if (!called && !(jaccard(t.tokens, core) >= SIM || (!!vec && cosine(t.vec, vec) >= EMBED_SIM))) continue;
    asks++;
    if (called) calls++;
  }
  return { asks, calls };
}

/* ---------------------------------------------------------------- the whole pass */

export interface Analysis {
  turns: Turn[];
  tasks: Task[];
  drafts: Draft[];
}

export function analyze(events: Ev[], prices: Prices, days: number, vectors?: Map<string, Float32Array>): Analysis {
  const originals = new Map<string, Map<string, number>>();
  const turns = buildTurns(events, prices, originals);
  if (vectors?.size) for (const t of turns) if (t.ph) t.vec = vectors.get(t.ph);
  const tasks = buildTasks(turns);
  measureReExploring(turns, tasks);

  const clusters = clusterPrompts([...turns].sort((a, b) => a.start - b.start));
  const questions = clusters.filter(isQuestion);
  // A skill is for a piece of work people start on. Follow-ups inside a task ("still failing,
  // check the other file") repeat too, but they are steering, not something to package.
  const openers = new Set(tasks.map((t) => t.turns[0].id));
  const repeated = clusters.filter((c) => !isQuestion(c) && c.members.filter((m) => openers.has(m.id)).length >= c.members.length / 2);
  const skills = repeated.map((c) => skillDraft(c, originals, days));
  const issues = issueDrafts(turns);
  const loops = loopDrafts(turns);
  const routing = routingDrafts(turns, prices);
  const context = contextDrafts(turns, tasks, issues, questions, skills, days);
  const drafts = [...skills, ...context, ...issues, ...loops, ...routing].sort((a, b) => b.saving - a.saving);

  // For each task, the single biggest thing that would have made it cheaper.
  const skillOf = new Map<string, { d: Draft; target: number }>();
  repeated.forEach((c, i) => {
    const target = bestQuarter(c.members.map((m) => m.cost));
    for (const m of c.members) skillOf.set(m.id, { d: skills[i], target });
  });
  const issueWaste = new Map<string, { d: Draft; waste: number }>();
  for (const d of issues) {
    for (const t of turns) {
      if (t.repo !== d.repo) continue;
      const hits = t.tools.filter((c) => !c.ok && (c.tool === 'Bash' ? normCmd(c.target) : c.tool) === d.data.cmd && normErr(c.text) === d.data.err).length;
      if (!hits) continue;
      const waste = (hits * t.cost) / Math.max(1, t.llm.length);
      if (waste > (issueWaste.get(t.id)?.waste ?? 0)) issueWaste.set(t.id, { d, waste });
    }
  }
  const routeOf = new Map(routing.map((d) => [`${d.repo}\u0000${d.data.model}`, d]));
  const contextOf = new Map(context.map((d) => [d.repo, d]));
  const loopOf = new Map(loops.map((d) => [d.repo, d]));

  for (const task of tasks) {
    const options: [number, string, string][] = [];
    for (const t of task.turns) {
      const s = skillOf.get(t.id);
      if (s && t.cost > s.target) options.push([t.cost - s.target, `Use the "${s.d.data.slug}" skill: the best runs of this ask cost ${usd(s.target)}`, s.d.id]);
      const l = loopIn(t);
      if (l) options.push([loopWaste(t, l.repeats), `Agent repeated ${code(l.what)} ${l.repeats} times`, loopOf.get(t.repo)?.id ?? '']);
      const iw = issueWaste.get(t.id);
      if (iw) options.push([iw.waste, `Hit a known pitfall: ${code(String(iw.d.data.cmd))}${iw.d.data.fix ? `, use ${code(String(iw.d.data.fix))}` : ''}`, iw.d.id]);
      const r = isSimple(t) ? routeOf.get(`${t.repo}\u0000${t.model}`) : undefined;
      if (r) options.push([t.cost * (1 - (prices.cheaper(t.model)?.ratio ?? 1)), `Small ask: a ${r.data.cheaper}-class model would do`, r.id]);
    }
    const ctx = contextOf.get(task.repo);
    if (ctx && task.orientHot > 0) options.push([task.orientHot, `Start from the repo context file: ${usd(task.orientHot)} went on re-opening files every session reads`, ctx.id]);
    // Several small asks in one task add up; merge routing options into one line.
    const routes = options.filter((o) => o[1].startsWith('Small ask'));
    if (routes.length > 1) {
      const total = sum(routes.map((o) => o[0]));
      options.push([total, `${routes.length} small asks: ${routes[0][1].slice('Small ask: '.length)}`, routes[0][2]]);
    }
    const bestOpt = options.sort((a, b) => b[0] - a[0])[0];
    if (bestOpt && bestOpt[0] > 0) {
      task.hintSaving = Math.min(bestOpt[0], task.cost * 0.9);
      task.hint = bestOpt[1];
      task.hintRec = bestOpt[2];
    }
  }
  return { turns, tasks, drafts };
}
