import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsFromOtlpLogs, eventsFromOtlpTraces } from '../src/otel.js';

const attrs = (o: Record<string, string | number | boolean>) =>
  Object.entries(o).map(([key, v]) => ({ key, value: typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } }));
const rec = (name: string, sec: number, a: Record<string, string | number | boolean>) => ({ timeUnixNano: String(BigInt(1796724000 + sec) * 1_000_000_000n), body: { stringValue: `claude_code.${name}` }, attributes: attrs({ 'event.name': name, 'session.id': 'S1', 'user.email': 'asha@example.com', 'event.sequence': sec, ...a }) });

test('Claude Code telemetry logs become prompts, cost and tool calls', () => {
  const body = {
    resourceLogs: [{
      resource: { attributes: attrs({ 'service.name': 'claude-code', 'contextops.repo': 'shop-api' }) },
      scopeLogs: [{ logRecords: [
        rec('user_prompt', 1, { prompt: 'run the tests', prompt_length: 13 }),
        rec('api_request', 2, { model: 'claude-sonnet-4-5', cost_usd: 0.0123, input_tokens: 10, output_tokens: 20, cache_read_tokens: 300, cache_creation_tokens: 0 }),
        rec('tool_result', 3, { tool_name: 'Bash', success: 'false', error: 'Missing script: test', tool_input: '{"command":"npm test"}' }),
        rec('tool_decision', 4, { decision: 'accept' }),
      ] }],
    }],
  };
  const evs = eventsFromOtlpLogs(body);
  assert.deepEqual(evs.map((e) => e.kind), ['prompt', 'llm', 'tool']);
  assert.ok(evs.every((e) => e.dev === 'asha@example.com' && e.repo === 'shop-api' && e.session === 'S1' && e.source === 'claude-code'));
  assert.equal(evs[0].text, 'run the tests');
  assert.deepEqual([evs[1].cost, evs[1].cacheRead], [0.0123, 300]);
  assert.deepEqual([evs[2].tool, evs[2].target, evs[2].ok, evs[2].text], ['Bash', 'npm test', false, 'Missing script: test']);
  assert.equal(new Set(eventsFromOtlpLogs(body).map((e) => e.uid)).size, 3, 'same payload gives the same ids');
  assert.deepEqual(eventsFromOtlpLogs({}), []);
});

test('redacted prompts keep the turn but carry no text', () => {
  const evs = eventsFromOtlpLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: [rec('user_prompt', 1, { prompt: '<REDACTED>' })] }] }] });
  assert.equal(evs[0].text, '');
});

test('generic GenAI trace spans become cost and tool calls', () => {
  const span = (id: string, a: Record<string, string | number | boolean>, status = 0) => ({ traceId: 'T1', spanId: id, parentSpanId: 'root', name: 'x', startTimeUnixNano: '1796724000000000000', endTimeUnixNano: '1796724002000000000', attributes: attrs(a), status: { code: status, message: status ? 'boom' : '' } });
  const evs = eventsFromOtlpTraces({ resourceSpans: [{ resource: { attributes: attrs({ 'contextops.dev': 'ben', 'contextops.repo': 'web-app' }) }, scopeSpans: [{ spans: [
    span('1', { 'gen_ai.request.model': 'gpt-5-mini', 'gen_ai.usage.input_tokens': 1000, 'gen_ai.usage.output_tokens': 200 }),
    span('2', { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'search', 'gen_ai.tool.call.arguments': '{"query":"refund policy"}' }, 2),
  ] }] }] });
  assert.deepEqual(evs.map((e) => [e.kind, e.dev, e.repo, e.session]), [['llm', 'ben', 'web-app', 'T1'], ['tool', 'ben', 'web-app', 'T1']]);
  assert.deepEqual([evs[0].model, evs[0].inTok, evs[0].outTok], ['gpt-5-mini', 1000, 200]);
  assert.deepEqual([evs[1].tool, evs[1].target, evs[1].ok, evs[1].text], ['search', 'refund policy', false, 'boom']);
});
