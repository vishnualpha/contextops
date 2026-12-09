import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { seedDemo } from '../src/demo.js';
import { normCmd, normErr, tokenize } from '../src/analyze.js';
import { Prices, pricesFromModelsDev } from '../src/prices.js';
import { markdownReport } from '../src/report.js';
import type { Ev } from '../src/types.js';
import { DAY } from '../src/util.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const engine = () => new Engine(loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'contextops-')), llm: null, token: '' }), ':memory:');

test('helpers reduce commands, errors and prompts to their stable part', () => {
  assert.equal(normCmd('cd api && CI=1 npm run test:unit -- --watch'), 'npm run test:unit');
  assert.equal(normCmd('git commit -m "x"'), 'git commit');
  assert.equal(normErr('Exit code 1\nError: ENOENT: no such file or directory, open \'/Users/a/x.ts\' at line 42'), normErr('Exit code 1\nError: ENOENT: no such file or directory, open \'/home/b/y.ts\' at line 7'));
  assert.deepEqual(tokenize('Can you please run the tests and fix the failing ones?'), ['run', 'test', 'fix', 'fail', 'ones']);
  assert.deepEqual(tokenize('/run-tests unit only'), ['run', 'test', 'unit', 'only']);
});

test('prices: built-in fallback, reported cost wins, cheaper sibling, models.dev import', () => {
  const p = new Prices();
  const call: Ev = { uid: 'x', ts: 0, dev: 'd', source: 's', session: 's', repo: 'r', kind: 'llm', model: 'claude-sonnet-4-5', inTok: 1e6, outTok: 1e6 };
  assert.equal(p.cost(call), 18);
  assert.equal(p.cost({ ...call, cost: 0.5 }), 0.5);
  assert.equal(p.cost({ ...call, model: 'mystery-1' }), 0);
  assert.deepEqual([...p.unpriced], ['mystery-1']);
  assert.equal(p.cheaper('claude-opus-4-1')!.model, 'claude-sonnet');
  assert.equal(p.cheaper('claude-haiku-4-5'), null);
  const table = pricesFromModelsDev({ acme: { models: { 'Acme-Large': { cost: { input: 2, output: 8, cache_read: 0.2 } }, broken: {} } } });
  assert.deepEqual(table, { 'acme-large': { in: 2, out: 8, cacheRead: 0.2, cacheWrite: 2.5 } });
});

test('demo week: finds every kind of recommendation and generates usable files', () => {
  const e = engine();
  seedDemo(e, NOW);
  const s = e.refresh(NOW);
  assert.ok(s.totals.tasks > 30 && s.totals.cost > 10);
  assert.ok(s.totals.saving > 0 && s.totals.saving < s.totals.cost, 'avoidable spend is a part of spend');
  assert.deepEqual([...new Set(s.recs.map((r) => r.kind))].sort(), ['context', 'issue', 'loop', 'routing', 'skill']);

  const skill = s.recs.find((r) => r.kind === 'skill' && r.repo === 'checkout-api' && r.status !== 'open')!;
  assert.match(skill.file, /^---\nname: [a-z-]+\ndescription: .+\n---\n<!-- contextops:rec=[a-f0-9]{12} -->/);
  assert.match(skill.file, /## Steps that worked/);
  assert.match(skill.artifactPath, /^\.claude\/skills\/[a-z-]+\/SKILL\.md$/);

  const issue = s.recs.find((r) => r.kind === 'issue')!;
  assert.match(issue.title, /npm test/);
  assert.match(issue.summary, /npm run test:unit/, 'names the command that worked right after');

  const ctx = s.recs.find((r) => r.kind === 'context' && r.repo === 'checkout-api')!;
  for (const part of ['## Start here', 'src/middleware/auth.ts', '## Commands the team uses', '## Known pitfalls', '## Questions people keep asking', 'PUBLIC_ROUTES']) assert.ok(ctx.file.includes(part), `context file has ${part}`);

  const routing = s.recs.find((r) => r.kind === 'routing' && r.repo === 'web-app')!;
  assert.match(routing.title, /small asks ran on claude-opus-4-1/);

  const hinted = s.tasks.filter((t) => t.hint);
  assert.ok(hinted.length > 10);
  assert.ok(s.tasks.every((t) => t.saving <= t.cost));
  assert.match(markdownReport(s), /\| Developer \| Tasks \|/);
  e.close();
});

test('a fix that was applied is measured against its frozen baseline', () => {
  const e = engine();
  seedDemo(e, NOW);
  const skill = e.refresh(NOW).recs.find((r) => r.kind === 'skill' && r.repo === 'checkout-api' && r.appliedAt)!;
  assert.equal(skill.status, 'verified');
  assert.ok(skill.after! < skill.baseline * 0.9, `${skill.after} < ${skill.baseline}`);
  assert.ok(skill.afterN! >= 3);
  e.close();
});

test('a generated file found in a repo marks its recommendation applied; too little data gives no verdict', () => {
  const e = engine();
  seedDemo(e, NOW);
  const rec = e.refresh(NOW).recs.find((r) => r.kind === 'context' && r.status === 'open')!;
  e.ingest('ben@example.com', [], [{ repo: rec.repo, recId: rec.id, path: 'CONTEXTOPS.md' }], NOW);
  const after = e.refresh(NOW).recs.find((r) => r.id === rec.id)!;
  assert.deepEqual([after.status, after.appliedBy, after.afterN], ['applied', 'ben@example.com', 0]);
  e.close();
});

test('old traces are deleted, bad rows are refused, duplicates are ignored', () => {
  const e = engine();
  const ev = (uid: string, ts: number): Ev => ({ uid, ts, dev: 'd', source: 'otel', session: 's', repo: 'r', kind: 'prompt', text: 'hello there friend' });
  assert.equal(e.ingest('d', [ev('a', NOW - 2 * DAY), ev('a', NOW - 2 * DAY), ev('old', NOW - 9 * DAY), ev('future', NOW + 3 * DAY), { nope: 1 }, null], [], NOW), 1);
  assert.equal(e.refresh(NOW).events, 1);
  assert.equal(e.refresh(NOW + 6 * DAY).events, 0, 'gone once it is older than the window');
  e.close();
});

test('re-exploring spend is measured from the reads, not assumed', () => {
  const e = engine();
  seedDemo(e, NOW);
  const s = e.refresh(NOW);
  const ctx = s.recs.find((r) => r.kind === 'context' && r.repo === 'checkout-api')!;
  assert.match(ctx.summary, /of that went on opening those same files again/);
  const orient = Number(ctx.summary.match(/Agents spent \$([\d.]+)/)![1]);
  assert.ok(ctx.saving > 0 && ctx.saving < orient, `${ctx.saving} is a part of ${orient}`);
  e.close();
});

test('with a comparison group, the verdict compares the same period with and without the fix', () => {
  const e = engine();
  const base = NOW - 3 * DAY;
  let n = 0;
  // One run of the same ask: the agent explores first (cost) unless told otherwise.
  const runOf = (dev: string, at: number, calls: number): Ev[] => {
    const session = `s${++n}`;
    const ev = (kind: Ev['kind'], off: number, rest: Partial<Ev>): Ev => ({ uid: `${session}:${off}`, ts: at + off * 1000, dev, source: 'claude-code', session, repo: 'shop', kind, ...rest });
    return [
      ev('prompt', 0, { text: 'deploy the staging environment and verify health' }),
      ...Array.from({ length: calls }, (_, i) => ev('llm', i + 1, { model: 'claude-sonnet-4-5', cost: 0.1 })),
      ev('tool', calls + 1, { tool: 'Bash', target: './deploy.sh staging', ok: true }),
    ];
  };
  // Before: everyone's runs are expensive.
  e.ingest('x', [...runOf('a', base, 10), ...runOf('b', base + 60_000, 10), ...runOf('c', base + 120_000, 10), ...runOf('a', base + 180_000, 10)], [], NOW);
  const rec = e.refresh(NOW).recs.find((r) => r.kind === 'skill')!;
  assert.equal(rec.status, 'open');
  // Developer a installs the skill. Then a's runs get cheap while b and c, without it, stay expensive.
  const t1 = NOW - 2 * DAY;
  e.ingest('a', [], [{ repo: 'shop', recId: rec.id, path: '.claude/skills/x/SKILL.md' }], t1);
  const later = [0, 1, 2].flatMap((i) => [...runOf('a', t1 + (i + 1) * 600_000, 3), ...runOf(i % 2 ? 'b' : 'c', t1 + (i + 1) * 600_000 + 5000, 10)]);
  e.ingest('x', later, [], NOW);
  const after = e.refresh(NOW).recs.find((r) => r.id === rec.id)!;
  assert.deepEqual([after.status, after.basis, after.afterN, after.controlN], ['verified', 'control', 3, 3]);
  assert.ok(Math.abs(after.after! - 0.3) < 1e-9 && Math.abs(after.control! - 1.0) < 1e-9);

  // If the developers without it got just as cheap, the fix gets no credit even though "after" beats "before".
  const e2 = engine();
  n = 0;
  e2.ingest('x', [...runOf('a', base, 10), ...runOf('b', base + 60_000, 10), ...runOf('c', base + 120_000, 10), ...runOf('a', base + 180_000, 10)], [], NOW);
  const rec2 = e2.refresh(NOW).recs.find((r) => r.kind === 'skill')!;
  e2.ingest('a', [], [{ repo: 'shop', recId: rec2.id, path: 'x' }], t1);
  e2.ingest('x', [0, 1, 2].flatMap((i) => [...runOf('a', t1 + (i + 1) * 600_000, 3), ...runOf('b', t1 + (i + 1) * 600_000 + 5000, 3)]), [], NOW);
  const flat = e2.refresh(NOW).recs.find((r) => r.id === rec2.id)!;
  assert.deepEqual([flat.status, flat.basis], ['not_reduced', 'control']);
  e.close();
  e2.close();
});

test('synonyms group differently worded asks without any model', () => {
  assert.deepEqual(tokenize('repair the broken build'), tokenize('fix the failing build'));
  assert.deepEqual(tokenize('implement pagination'), tokenize('add pagination'));
});
