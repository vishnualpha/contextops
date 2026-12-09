import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { describeFile, enrichContext } from '../src/describe.js';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import type { Ev } from '../src/types.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'contextops-'));

test('describes files from their own contents', () => {
  const root = tmp();
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
    return path.join(root, rel);
  };
  assert.equal(describeFile(put('src/auth.ts', '/**\n * Verifies bearer tokens and attaches the user to the request. Used by every route.\n */\nexport function requireUser() {}\nexport const PUBLIC_ROUTES = [];\n')), 'Verifies bearer tokens and attaches the user to the request; defines requireUser, PUBLIC_ROUTES');
  assert.equal(describeFile(put('svc/pricing.py', '"""Price calculation with tax and rounding rules."""\n\ndef total(cart):\n    pass\n\nclass Money:\n    pass\n')), 'Price calculation with tax and rounding rules; defines total, Money');
  assert.equal(describeFile(put('env.ts', '// eslint-disable\nexport const env = {};\n')), 'defines env');
  assert.equal(describeFile(put('package.json', JSON.stringify({ name: 'shop', scripts: { 'test:unit': 'vitest', build: 'tsc' } }))), 'scripts: test:unit, build');
  assert.equal(describeFile(put('README.md', '# Checkout API\n\nHandles carts, pricing and payment capture for the web shop.\n')), 'Checkout API: Handles carts, pricing and payment capture for the web shop');
  assert.equal(describeFile(put('data.bin', 'a\u0000b')), '');
  assert.equal(describeFile(path.join(root, 'missing.ts')), '');

  const md = '## Start here\n- `src/auth.ts` — read in 9 of 12 sessions\n- `gone.ts` — read in 3 of 12 sessions\n- `../outside.ts` — read in 3 of 12 sessions\n';
  const r = enrichContext(md, root);
  assert.equal(r.described, 1);
  assert.match(r.text, /- `src\/auth\.ts` — Verifies bearer tokens .* \(read in 9 of 12 sessions\)/);
  assert.match(r.text, /- `gone\.ts` — read in 3 of 12 sessions/);
});

test('with an embedding model, asks worded differently are grouped by meaning', async () => {
  // A stand-in embedding endpoint: deploy-flavoured prompts point one way, everything else another.
  let calls = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls++;
      const j = JSON.parse(body);
      assert.equal(j.model, 'embed-1');
      const data = (j.input as string[]).map((t, index) => ({ index, embedding: /ship|release|rollout|live/.test(t) ? [1, 0.05 * (index % 3), 0] : [0, 0.1, 1] }));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: data.reverse() }));
    });
  });
  const url: string = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)));
  const now = Date.now();
  const asks = ['ship the current branch to production', 'cut a release for the payments service', 'do the rollout of version two today', 'push this change live for customers'];
  const events: Ev[] = asks.flatMap((text, i) => {
    const base = { ts: now - (i + 1) * 3_600_000, dev: `d${i % 2}`, source: 'claude-code', session: `s${i}`, repo: 'shop' };
    return [
      { ...base, uid: `p${i}`, kind: 'prompt' as const, text },
      { ...base, uid: `l${i}`, ts: base.ts + 1000, kind: 'llm' as const, model: 'claude-sonnet-4-5', cost: 0.5 + i * 0.3 },
      { ...base, uid: `t${i}`, ts: base.ts + 2000, kind: 'tool' as const, tool: 'Bash', target: './release.sh', ok: true },
    ];
  });
  const mk = (embedModel: string) => new Engine(loadConfig({ dataDir: tmp(), token: '', llm: { baseUrl: url + '/v1', apiKey: '', model: 'm', embedModel } }), ':memory:');
  try {
    const plain = mk('');
    plain.ingest('x', events);
    assert.equal(plain.refresh().recs.filter((r) => r.kind === 'skill').length, 0, 'no shared words, so no group without embeddings');
    assert.equal(await plain.embedSome(), 0);
    plain.close();

    const smart = mk('embed-1');
    smart.ingest('x', events);
    assert.equal(smart.refresh().recs.filter((r) => r.kind === 'skill').length, 0);
    assert.equal(await smart.embedSome(), 4);
    const skills = smart.refresh().recs.filter((r) => r.kind === 'skill');
    assert.equal(skills.length, 1);
    assert.match(skills[0].summary, /Asked 4 times by 2 developers/);
    assert.equal(await smart.embedSome(), 0, 'each prompt is embedded once');
    assert.equal(calls, 1);
    smart.close();
  } finally {
    srv.close();
  }
});
