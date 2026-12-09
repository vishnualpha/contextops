import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import '../src/db.js';
import { claudeFiles, parseClaudeFile } from '../src/collect/claude.js';
import { parseCodexFile } from '../src/collect/codex.js';
import { parseCursorDb } from '../src/collect/cursor.js';
import { scanArtifacts } from '../src/collect/index.js';
import { scrub } from '../src/scrub.js';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'test', 'fixtures');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'contextops-'));

test('Claude Code log: prompts, one cost row per API reply, tool results, answers', () => {
  const evs = parseClaudeFile(path.join(fixtures, 'claude.jsonl'), 'me');
  const by = (k: string) => evs.filter((e) => e.kind === k);
  assert.deepEqual(by('prompt').map((e) => e.text), ['run the tests and fix failures. token=abcdef123456', '/run-tests unit only']);
  assert.equal(by('llm').length, 3, 'the reply split over two lines is counted once');
  assert.deepEqual([by('llm')[0].inTok, by('llm')[0].outTok, by('llm')[0].cacheRead, by('llm')[0].cacheWrite], [100, 50, 1000, 200]);
  const [bash, read] = by('tool');
  assert.deepEqual([bash.tool, bash.target, bash.ok], ['Bash', 'npm test', false]);
  assert.match(bash.text!, /Missing script/);
  assert.deepEqual([read.tool, read.target, read.ok], ['Read', 'package.json', true]);
  assert.equal(by('answer')[0].text, 'The script is test:unit.');
  assert.ok(evs.every((e) => e.repo === 'shop-api' && e.session === 'claude' && e.dev === 'me'));
});

test('Claude Code log: respects the time window', () => {
  const evs = parseClaudeFile(path.join(fixtures, 'claude.jsonl'), 'me', Date.parse('2026-12-08T10:00:30Z'));
  assert.deepEqual(evs.map((e) => e.kind), ['prompt']);
});

test('real Claude Code logs on this machine parse without error', (t) => {
  const files = claudeFiles(0);
  if (!files.length) return t.skip('no local Claude Code logs');
  for (const f of files.slice(0, 3)) {
    const evs = parseClaudeFile(f, 'me');
    assert.ok(Array.isArray(evs));
    assert.equal(new Set(evs.map((e) => e.uid)).size, evs.length, 'ids are unique');
  }
});

test('Codex log: shell reads, failed commands, patches, cached tokens', () => {
  const evs = parseCodexFile(path.join(fixtures, 'codex.jsonl'), 'me');
  assert.deepEqual(evs.map((e) => e.kind), ['prompt', 'tool', 'llm', 'tool', 'tool', 'answer']);
  const tools = evs.filter((e) => e.kind === 'tool');
  assert.deepEqual(tools.map((e) => [e.tool, e.target, e.ok]), [['Read', 'app/api/README.md', true], ['Bash', 'pnpm test', false], ['Edit', 'app/api/health/route.ts', true]]);
  const llm = evs.find((e) => e.kind === 'llm')!;
  assert.deepEqual([llm.model, llm.inTok, llm.cacheRead, llm.outTok], ['gpt-5-codex', 200, 1000, 300]);
  assert.ok(evs.every((e) => e.session === 'cx-1' && e.repo === 'web-app'));
});

test('Cursor database: prompts, tool calls and token counts (assumed layout)', () => {
  const file = path.join(tmp(), 'state.vscdb');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)');
  const put = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
  const t0 = Date.parse('2026-12-08T09:00:00Z');
  put.run('composerData:c1', JSON.stringify({ composerId: 'c1', createdAt: t0, lastUpdatedAt: t0 + 60000, fullConversationHeadersOnly: [{ bubbleId: 'b1', type: 1 }, { bubbleId: 'b2', type: 2 }, { bubbleId: 'b3', type: 2 }] }));
  put.run('bubbleId:c1:b1', JSON.stringify({ bubbleId: 'b1', type: 1, text: 'fix the login bug' }));
  put.run('bubbleId:c1:b2', JSON.stringify({ bubbleId: 'b2', type: 2, toolFormerData: { name: 'run_terminal_cmd', rawArgs: '{"command":"npm test"}', status: 'error', result: 'Missing script' } }));
  put.run('bubbleId:c1:b3', JSON.stringify({ bubbleId: 'b3', type: 2, text: 'Fixed.', tokenCount: { inputTokens: 500, outputTokens: 80 }, modelInfo: { modelName: 'claude-sonnet-4-5' } }));
  db.close();
  const evs = parseCursorDb(file, 'me');
  assert.deepEqual(evs.map((e) => e.kind), ['prompt', 'tool', 'answer', 'llm']);
  assert.deepEqual([evs[1].tool, evs[1].target, evs[1].ok], ['Bash', 'npm test', false]);
  assert.equal(evs[3].inTok, 500);
  assert.deepEqual(parseCursorDb(path.join(tmp(), 'missing.vscdb'), 'me'), []);
});

test('secrets are removed from text', () => {
  assert.equal(scrub('token=abcdef123456 ok'), 'token=[removed] ok');
  assert.ok(!scrub('key sk-ant-abcdefghijklmnopqrstuvwxyz')!.includes('abcdefghijkl'));
  assert.ok(!scrub('curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz"')!.includes('abcdefghijkl'));
  assert.equal(scrub('postgres://app:hunter22@db/x'), 'postgres://app:[removed]@db/x');
  assert.equal(scrub('nothing secret here'), 'nothing secret here');
});

test('finds installed generated files by their marker', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.claude', 'skills', 'run-tests'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'skills', 'run-tests', 'SKILL.md'), '---\nname: x\n---\n<!-- contextops:rec=0123456789ab -->\n');
  fs.writeFileSync(path.join(root, 'CONTEXTOPS.md'), '<!-- contextops:rec=aaaaaaaaaaaa -->\n# ctx');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'no marker');
  const found = scanArtifacts([{ name: 'shop-api', root }]).filter((a) => a.repo === 'shop-api');
  assert.deepEqual(found.map((a) => a.recId).sort(), ['0123456789ab', 'aaaaaaaaaaaa']);
});
