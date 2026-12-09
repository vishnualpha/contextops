import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { markdownReport } from '../src/report.js';
import type { Ev } from '../src/types.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-09T12:00:00Z');
const engine = () => new Engine(loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'contextops-')), llm: null, token: '', hideAlpha: true }), ':memory:');

/** One ask and the work it led to. `skill` adds a call to that skill, the way Claude Code logs it. */
function ask(i: number, ts: number, dev: string, source: string, skill = ''): Ev[] {
  const base = { ts, dev, source, session: `s-${dev}-${i}`, repo: 'billing-api' };
  const id = `${source}:${dev}:${i}`;
  return [
    { ...base, uid: `${id}:p`, kind: 'prompt', text: 'write the release notes for this version from the merged changes' },
    { ...base, ts: ts + 1000, uid: `${id}:l`, kind: 'llm', model: 'claude-sonnet-4-5', cost: 0.4, outTok: 900 },
    ...(skill ? [{ ...base, ts: ts + 1500, uid: `${id}:s`, kind: 'tool' as const, tool: 'Skill', target: skill, ok: true }] : []),
    { ...base, ts: ts + 2000, uid: `${id}:t`, kind: 'tool', tool: 'Bash', target: 'git log --oneline', ok: true },
    { ...base, ts: ts + 3000, uid: `${id}:a`, kind: 'answer', text: 'Release notes written.' },
  ];
}

const seed = (e: Engine): void => {
  const evs: Ev[] = [];
  ['asha', 'ben', 'chen', 'asha', 'ben'].forEach((dev, i) => evs.push(...ask(i, NOW - 60 * HOUR + i * HOUR, dev, 'claude-code')));
  e.ingest('team', evs, [], NOW - 48 * HOUR);
};
const skillOf = (e: Engine, now: number) => e.refresh(now).recs.find((r) => r.kind === 'skill')!;

test('a downloaded skill that matching asks never call is flagged "downloaded but not called"', () => {
  const e = engine();
  seed(e);
  const before = skillOf(e, NOW - 48 * HOUR);
  assert.ok(before, 'the repeated ask became a skill');
  assert.equal(before.usage ?? null, null, 'nothing is said before the file is downloaded');

  e.downloaded([before.id], NOW - 47 * HOUR);
  assert.deepEqual(skillOf(e, NOW - 46 * HOUR).usage, { asks: 0, calls: 0, unused: false }, 'no asks since the download: no verdict');

  // Two more asks, still no call: under the minimum, so it stays quiet.
  e.ingest('team', [...ask(10, NOW - 40 * HOUR, 'asha', 'claude-code'), ...ask(11, NOW - 39 * HOUR, 'ben', 'claude-code')], [], NOW - 38 * HOUR);
  assert.equal(skillOf(e, NOW - 38 * HOUR).usage!.unused, false);

  e.ingest('team', ask(12, NOW - 30 * HOUR, 'chen', 'claude-code'), [], NOW - 29 * HOUR);
  const flagged = skillOf(e, NOW - 29 * HOUR);
  assert.deepEqual(flagged.usage, { asks: 3, calls: 0, unused: true });
  assert.match(markdownReport(e.refresh(NOW - 29 * HOUR)), /\*\*Downloaded but not called\.\*\* 3 asks/);

  // The first trace that shows the skill being called clears the flag.
  const slug = flagged.artifactPath.split('/')[2];
  e.ingest('team', ask(13, NOW - 20 * HOUR, 'asha', 'claude-code', slug), [], NOW - 19 * HOUR);
  assert.deepEqual(skillOf(e, NOW - 19 * HOUR).usage, { asks: 4, calls: 1, unused: false });
});

test('agents whose traces do not record skill calls never count against a skill', () => {
  const e = engine();
  seed(e);
  const rec = skillOf(e, NOW - 48 * HOUR);
  e.downloaded([rec.id], NOW - 47 * HOUR);
  const evs: Ev[] = [];
  for (let i = 0; i < 5; i++) evs.push(...ask(20 + i, NOW - 40 * HOUR + i * HOUR, 'dana', 'codex'));
  e.ingest('team', evs, [], NOW - 30 * HOUR);
  assert.deepEqual(skillOf(e, NOW - 30 * HOUR).usage, { asks: 0, calls: 0, unused: false });
});

test('only the first download is remembered', () => {
  const e = engine();
  seed(e);
  const rec = skillOf(e, NOW - 48 * HOUR);
  e.downloaded([rec.id], NOW - 47 * HOUR);
  e.downloaded([rec.id, '000000000000'], NOW - 10 * HOUR);
  assert.equal(skillOf(e, NOW - 9 * HOUR).downloadedAt, NOW - 47 * HOUR);
});
