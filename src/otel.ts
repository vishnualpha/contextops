import path from 'node:path';
import type { Ev } from './types.js';
import { targetOf } from './collect/common.js';
import { scrub } from './scrub.js';
import { hash, num } from './util.js';

type Attrs = Record<string, unknown>;

function anyValue(v: any): unknown {
  if (v == null || typeof v !== 'object') return v;
  if ('stringValue' in v) return v.stringValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('boolValue' in v) return v.boolValue;
  if ('arrayValue' in v) return (v.arrayValue?.values ?? []).map(anyValue);
  if ('kvlistValue' in v) return flatten(v.kvlistValue?.values);
  return undefined;
}

function flatten(list: any): Attrs {
  const out: Attrs = {};
  if (Array.isArray(list)) for (const kv of list) if (kv?.key) out[kv.key] = anyValue(kv.value);
  return out;
}

const nanoToMs = (v: unknown): number => {
  if (v == null) return NaN;
  try {
    return Number(BigInt(String(v)) / 1_000_000n);
  } catch {
    return NaN;
  }
};

const str = (...vals: unknown[]): string => {
  for (const v of vals) {
    if (typeof v === 'string' && v) return v;
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0]) return v[0];
  }
  return '';
};

const truthy = (v: unknown): boolean => v === true || v === 'true' || v === 1 || v === '1';

interface Who {
  dev: string;
  repo: string;
  session: string;
}

function who(a: Attrs, r: Attrs, fallbackDev: string, fallbackSession: string): Who {
  const hostPath = str(a['workspace.host_paths'], r['workspace.host_paths']);
  return {
    dev: str(a['contextops.dev'], r['contextops.dev'], a['user.email'], r['user.email'], fallbackDev, a['user.account_uuid'], a['user.id'], r['user.id']) || 'unknown',
    repo: str(a['contextops.repo'], r['contextops.repo'], a['repository'], r['repository'], a['vcs.repository.name'], r['vcs.repository.name']) || (hostPath ? path.basename(hostPath) : '') || 'unknown',
    session: str(a['session.id'], a['conversation.id'], a['gen_ai.conversation.id'], r['session.id']) || fallbackSession,
  };
}

function parseJson(v: unknown): any {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  try {
    return JSON.parse(v);
  } catch {
    return { command: v };
  }
}

/**
 * OTLP/HTTP JSON logs -> events. Understands the events Claude Code and Codex CLI emit
 * (user_prompt, api_request, tool_result, api_error, sse_event). Anything else is ignored.
 */
export function eventsFromOtlpLogs(body: any, fallbackDev = ''): Ev[] {
  const out: Ev[] = [];
  for (const rl of body?.resourceLogs ?? []) {
    const r = flatten(rl?.resource?.attributes);
    const service = str(r['service.name']).toLowerCase();
    for (const sl of rl?.scopeLogs ?? []) {
      for (const rec of sl?.logRecords ?? []) {
        const a = flatten(rec?.attributes);
        const full = str(a['event.name'], anyValue(rec?.body)).toLowerCase();
        const name = full.includes('.') ? full.slice(full.lastIndexOf('.') + 1) : full;
        const source = full.startsWith('codex') || service.includes('codex') ? 'codex' : full.startsWith('claude') || service.includes('claude') ? 'claude-code' : 'otel';
        let ts = nanoToMs(rec?.timeUnixNano);
        if (!isFinite(ts) || ts <= 0) ts = nanoToMs(rec?.observedTimeUnixNano);
        if (!isFinite(ts) || ts <= 0) ts = Date.parse(str(a['event.timestamp']));
        if (!isFinite(ts)) continue;
        const w = who(a, r, fallbackDev, 'otel');
        const uid = 'ot:' + hash([source, w.session, name, rec?.timeUnixNano, a['event.sequence'], a['tool_use_id'], a['request_id'], a['prompt.id']].join('|'), 20);
        const base = { uid, ts, dev: w.dev, source, session: w.session, repo: w.repo };

        if (name === 'user_prompt') {
          const text = str(a['prompt'], a['prompt_text']);
          out.push({ ...base, kind: 'prompt', text: /^<?redacted>?$/i.test(text) ? '' : scrub(text.slice(0, 2000)) });
        } else if (name === 'api_request') {
          const cost = a['cost_usd'];
          out.push({
            ...base, kind: 'llm', model: str(a['model']),
            inTok: num(a['input_tokens']), outTok: num(a['output_tokens']),
            cacheRead: num(a['cache_read_tokens']), cacheWrite: num(a['cache_creation_tokens']),
            cost: cost === undefined ? null : num(cost),
          });
        } else if (name === 'sse_event' && a['input_token_count'] !== undefined) {
          const cached = num(a['cached_token_count']);
          out.push({
            ...base, kind: 'llm', model: str(a['model'], a['slug']) || 'gpt-5-codex',
            inTok: Math.max(0, num(a['input_token_count']) - cached), cacheRead: cached, outTok: num(a['output_token_count']),
          });
        } else if (name === 'tool_result') {
          const tool = str(a['tool_name'], a['tool.name']) || 'tool';
          const input = parseJson(a['tool_input'] ?? a['tool_parameters'] ?? a['arguments']);
          const ok = a['success'] === undefined ? true : truthy(a['success']);
          out.push({
            ...base, kind: 'tool', tool, target: scrub(targetOf(tool, input, '')), ok,
            text: ok ? undefined : scrub(str(a['error'], a['output'], a['error_type']).slice(0, 600)),
            size: num(a['tool_result_size_bytes']) || undefined,
          });
        } else if (name === 'api_error') {
          out.push({ ...base, kind: 'tool', tool: 'API', target: str(a['model']), ok: false, text: `API error ${str(String(a['status_code'] ?? ''))} ${str(a['error'])}`.trim().slice(0, 600) });
        }
      }
    }
  }
  return out;
}

/**
 * OTLP/HTTP JSON traces -> events, for any tool that follows the OpenTelemetry GenAI or
 * OpenInference conventions: model calls become cost, tool spans become tool calls and errors.
 */
export function eventsFromOtlpTraces(body: any, fallbackDev = ''): Ev[] {
  const out: Ev[] = [];
  for (const rs of body?.resourceSpans ?? []) {
    const r = flatten(rs?.resource?.attributes);
    for (const ss of rs?.scopeSpans ?? []) {
      for (const span of ss?.spans ?? []) {
        const a = flatten(span?.attributes);
        const ts = nanoToMs(span?.endTimeUnixNano ?? span?.startTimeUnixNano);
        if (!isFinite(ts)) continue;
        const w = who(a, r, fallbackDev, str(span?.traceId) || 'otel');
        const base = { uid: `ot:${span?.traceId}:${span?.spanId}`, ts, dev: w.dev, source: 'otel', session: w.session, repo: w.repo };
        const failed = span?.status?.code === 2 || span?.status?.code === 'STATUS_CODE_ERROR';
        const kind = str(a['openinference.span.kind']).toUpperCase();
        const op = str(a['gen_ai.operation.name']);
        const toolName = str(a['gen_ai.tool.name'], a['tool.name']);

        if (toolName || op === 'execute_tool' || kind === 'TOOL') {
          const tool = toolName || str(span?.name) || 'tool';
          const input = parseJson(a['gen_ai.tool.call.arguments'] ?? a['input.value'] ?? a['tool.parameters']);
          out.push({ ...base, kind: 'tool', tool, target: scrub(targetOf(tool, input, '')), ok: !failed, text: failed ? scrub(str(span?.status?.message, a['exception.message'], a['error.type']).slice(0, 600)) : undefined });
          continue;
        }
        const inTok = a['gen_ai.usage.input_tokens'] ?? a['llm.token_count.prompt'] ?? a['gen_ai.usage.prompt_tokens'];
        const outTok = a['gen_ai.usage.output_tokens'] ?? a['llm.token_count.completion'] ?? a['gen_ai.usage.completion_tokens'];
        if (inTok !== undefined || outTok !== undefined) {
          const cached = num(a['gen_ai.usage.cache_read_input_tokens'] ?? a['llm.token_count.prompt_details.cache_read']);
          out.push({
            ...base, kind: 'llm', model: str(a['gen_ai.response.model'], a['gen_ai.request.model'], a['llm.model_name']),
            inTok: Math.max(0, num(inTok) - (a['llm.token_count.prompt'] !== undefined ? cached : 0)), outTok: num(outTok), cacheRead: cached,
            cacheWrite: num(a['gen_ai.usage.cache_creation_input_tokens']),
          });
          continue;
        }
        // The top span of an agent run usually carries what the person asked for.
        const asked = str(a['contextops.prompt'], a['user.prompt'], !span?.parentSpanId ? a['input.value'] : '');
        if (asked) out.push({ ...base, kind: 'prompt', ts: nanoToMs(span?.startTimeUnixNano) || ts, text: scrub(asked.slice(0, 2000)) });
      }
    }
  }
  return out;
}
