import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { createServer } from '../src/server.js';
import { demoEvents } from '../src/demo.js';

/** Read file names back out of a zip by walking its central directory, checking each stored CRC. */
function zipNames(buf: Buffer): string[] {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'has an end record');
  let at = buf.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    names.push(buf.subarray(at + 46, at + 46 + nameLen).toString('utf8'));
    const data = buf.subarray(local + 30 + nameLen, local + 30 + nameLen + size);
    assert.equal(zlib.crc32(data), buf.readUInt32LE(at + 16), 'checksum matches');
    at += 46 + nameLen;
  }
  return names;
}

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'contextops-'));
const listen = (srv: http.Server): Promise<string> => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`)));

test('server: token, ingest, report, file download, status change, telemetry', async () => {
  const engine = new Engine(loadConfig({ dataDir: dir(), token: 'team-secret', llm: null }), ':memory:');
  const srv = createServer(engine);
  const url = await listen(srv);
  const auth = { authorization: 'Bearer team-secret', 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(url + '/healthz')).status, 200);
    assert.equal((await fetch(url + '/api/state')).status, 401);
    assert.equal((await fetch(url + '/api/state', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const login = await fetch(url + '/?token=team-secret', { redirect: 'manual' });
    assert.equal(login.status, 302);
    assert.match(login.headers.get('set-cookie') ?? '', /contextops_token=team-secret; .*HttpOnly/);

    const { before, after } = demoEvents(Date.now());
    const events = [...before, ...after];
    const res = await (await fetch(url + '/api/ingest', { method: 'POST', headers: auth, body: JSON.stringify({ dev: 'demo', events }) })).json();
    assert.equal(res.added, events.length);
    const again = await (await fetch(url + '/api/ingest', { method: 'POST', headers: auth, body: JSON.stringify({ dev: 'demo', events }) })).json();
    assert.equal(again.added, 0);
    assert.equal((await fetch(url + '/api/ingest', { method: 'POST', headers: auth, body: '{"events":"no"}' })).status, 400);

    const state = await (await fetch(url + '/api/state', { headers: auth })).json();
    assert.ok(state.recs.length >= 5);
    const html = await (await fetch(url + '/', { headers: auth })).text();
    assert.match(html, /<title>ContextOps<\/title>/);
    assert.match(await (await fetch(url + '/report.md', { headers: auth })).text(), /# ContextOps team report/);

    const rec = state.recs.find((r: any) => r.kind === 'skill');
    const file = await fetch(`${url}/api/recs/${rec.id}/file`, { headers: auth });
    assert.match(file.headers.get('content-disposition') ?? '', /SKILL\.md/);
    assert.ok((await file.text()).includes(`contextops:rec=${rec.id}`));
    assert.equal((await fetch(`${url}/api/recs/000000000000/file`, { headers: auth })).status, 404);

    assert.equal((await fetch(`${url}/api/recs/${rec.id}/status`, { method: 'POST', headers: auth, body: '{"status":"applied","by":"asha"}' })).status, 200);
    const now = await (await fetch(url + '/api/state', { headers: auth })).json();
    assert.equal(now.recs.find((r: any) => r.id === rec.id).appliedBy, 'asha');

    const files = await (await fetch(url + '/api/files?repo=checkout-api', { headers: auth })).json();
    assert.ok(files.files.some((f: any) => f.path === 'CONTEXTOPS.md'));

    const note = state.recs.find((r: any) => r.kind === 'issue');
    const noteFile = await fetch(`${url}/api/recs/${note.id}/file`, { headers: auth });
    assert.match(noteFile.headers.get('content-disposition') ?? '', /CONTEXTOPS-NOTES\.md/);
    assert.ok((await noteFile.text()).includes(`contextops:rec=${note.id}`));

    const one = await fetch(url + '/api/bundle.zip?repo=checkout-api', { headers: auth });
    assert.equal(one.headers.get('content-type'), 'application/zip');
    const names = zipNames(Buffer.from(await one.arrayBuffer()));
    for (const f of ['CONTEXTOPS.md', 'CONTEXTOPS-NOTES.md', 'CONTEXTOPS-README.txt']) assert.ok(names.includes(f), `zip has ${f}`);
    assert.ok(names.some((n) => /^\.claude\/skills\/[a-z-]+\/SKILL\.md$/.test(n)));
    const all = zipNames(Buffer.from(await (await fetch(url + '/api/bundle.zip', { headers: auth })).arrayBuffer()));
    assert.ok(all.includes('checkout-api/CONTEXTOPS.md') && all.includes('web-app/CONTEXTOPS.md'));
    assert.equal((await fetch(url + '/api/bundle.zip?repo=nope', { headers: auth })).status, 404);
    assert.equal((await fetch(url + '/fonts/saira.woff2')).headers.get('content-type'), 'font/woff2');
    assert.equal((await fetch(url + '/fonts/..%2Findex.html')).status, 401);

    const otlp = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), attributes: [{ key: 'event.name', value: { stringValue: 'api_request' } }, { key: 'model', value: { stringValue: 'claude-sonnet-4-5' } }, { key: 'cost_usd', value: { doubleValue: 0.5 } }, { key: 'session.id', value: { stringValue: 'otel-s' } }] }] }] }] };
    const before2 = engine.store.eventCount();
    const ot = await fetch(url + '/v1/logs', { method: 'POST', headers: { ...auth, 'x-contextops-dev': 'chen' }, body: JSON.stringify(otlp) });
    assert.deepEqual(await ot.json(), { partialSuccess: {} });
    assert.equal(engine.store.eventCount(), before2 + 1);
    assert.equal((await fetch(url + '/v1/logs', { method: 'POST', headers: { ...auth, 'content-type': 'application/x-protobuf' }, body: 'x' })).status, 415);
    assert.equal((await fetch(url + '/v1/metrics', { method: 'POST', headers: auth, body: '{}' })).status, 200);
  } finally {
    srv.close();
    engine.close();
  }
});

test('with an LLM configured, generated files are rewritten; a rewrite that loses the marker is refused', async () => {
  let calls = 0;
  let mode: 'good' | 'bad' = 'good';
  const llm = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls++;
      const draft: string = JSON.parse(body).messages[1].content;
      assert.equal(req.headers.authorization, 'Bearer k');
      const content = mode === 'good' ? '```markdown\n' + draft.replace('## ', '## Polished: ') + '\n```' : 'Here is a nicer file without the marker.';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  const llmUrl = await listen(llm);
  const engine = new Engine(loadConfig({ dataDir: dir(), token: '', llm: { baseUrl: llmUrl + '/v1', apiKey: 'k', model: 'm', embedModel: '' } }), ':memory:');
  try {
    const { before, after } = demoEvents(Date.now());
    engine.ingest('demo', [...before, ...after]);
    engine.refresh();
    assert.equal(await engine.polishSome(2), 2);
    const polished = engine.refresh().recs.filter((r) => r.polished);
    assert.equal(polished.length, 2);
    assert.ok(polished.every((r) => r.file.includes('Polished: ') && r.file.includes(`contextops:rec=${r.id}`) && !r.file.includes('```markdown')));
    mode = 'bad';
    const seen = calls;
    assert.equal(await engine.polishSome(2), 0);
    assert.equal(calls, seen + 2);
    assert.equal(engine.refresh().recs.filter((r) => r.polished).length, 2, 'templates stay in use for the refused ones');
    const quiet = calls;
    await engine.polishSome(50);
    await engine.polishSome(50);
    assert.ok(calls - quiet <= engine.refresh().recs.length, 'nothing is sent to the LLM twice');
  } finally {
    llm.close();
    engine.close();
  }
});
