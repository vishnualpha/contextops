import os from 'node:os';
import path from 'node:path';
import type { Ev } from '../types.js';
import { readJsonl, relTo, repoOf, shellCommand, walk } from './common.js';

export function codexDir(): string {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
}

export function codexFiles(sinceMs: number, dir = codexDir()): string[] {
  return walk(dir, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), sinceMs);
}

function parseArgs(raw: unknown): any {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { command: raw };
  }
}

/** Codex has no "read file" tool, it shells out. Spot the plain cases so file reads still count. */
function asRead(command: string): string | null {
  const m = command.match(/^\s*(?:cat|bat|nl|head(?:\s+-n?\s*\d+)?|tail(?:\s+-n?\s*\d+)?|sed\s+-n\s+'?[\d,]+p'?)\s+(?:--\s+)?([\w./@+-]+)\s*$/);
  return m ? m[1] : null;
}

function callInfo(p: any, root: string): { tool: string; target: string } {
  const name: string = p.name ?? (p.type === 'local_shell_call' ? 'shell' : 'tool');
  const args = p.type === 'local_shell_call' ? p.action ?? {} : parseArgs(p.arguments ?? p.input);
  if (name === 'apply_patch' || (typeof args.input === 'string' && args.input.includes('*** Begin Patch'))) {
    const patch = typeof args.input === 'string' ? args.input : typeof p.input === 'string' ? p.input : '';
    const m = patch.match(/\*\*\* (?:Update|Add|Delete) File: (.+)/);
    return { tool: 'Edit', target: m ? relTo(root, m[1].trim()) : '' };
  }
  const cmd = args.command ?? args.cmd;
  if (cmd !== undefined) {
    const command = Array.isArray(cmd) ? shellCommand(cmd) : String(cmd);
    if (command.includes('*** Begin Patch')) {
      const m = command.match(/\*\*\* (?:Update|Add|Delete) File: (.+)/);
      return { tool: 'Edit', target: m ? relTo(root, m[1].trim()) : '' };
    }
    const file = asRead(command);
    return file ? { tool: 'Read', target: relTo(root, file) } : { tool: 'Bash', target: command.slice(0, 300) };
  }
  const first = Object.values(args).find((v) => typeof v === 'string') as string | undefined;
  return { tool: name, target: first ? first.slice(0, 200) : '' };
}

function outcome(raw: unknown): { ok: boolean; text: string } {
  let text = typeof raw === 'string' ? raw : raw == null ? '' : JSON.stringify(raw);
  let code: number | null = null;
  if (typeof raw === 'string' && raw.trimStart().startsWith('{')) {
    try {
      const j = JSON.parse(raw);
      if (typeof j.output === 'string') text = j.output;
      if (typeof j.metadata?.exit_code === 'number') code = j.metadata.exit_code;
    } catch {
      /* plain text output */
    }
  } else if (raw && typeof raw === 'object') {
    const j = raw as any;
    if (typeof j.output === 'string') text = j.output;
    if (typeof j.metadata?.exit_code === 'number') code = j.metadata.exit_code;
  }
  if (code === null) {
    const m = text.match(/^(?:Exit code|Process exited with code):? (\d+)/im);
    if (m) code = Number(m[1]);
  }
  return { ok: code === null || code === 0, text };
}

/** Parse one Codex CLI session log (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl). */
export function parseCodexFile(file: string, dev: string, sinceMs = 0): Ev[] {
  const rows = readJsonl(file);
  const out: Ev[] = [];
  let session = path.basename(file, '.jsonl');
  let repo = 'unknown';
  let root = '';
  let model = '';
  let n = 0;
  let lastTotal = -1;
  const pending = new Map<string, { tool: string; target: string }>();
  const setCwd = (cwd: unknown) => {
    if (typeof cwd !== 'string' || !cwd) return;
    const info = repoOf(cwd);
    repo = info.name;
    root = info.root;
  };

  for (const o of rows) {
    const p = o.payload ?? {};
    const ts = Date.parse(o.timestamp);
    if (o.type === 'session_meta') {
      if (p.id) session = String(p.id);
      setCwd(p.cwd);
      continue;
    }
    if (o.type === 'turn_context') {
      setCwd(p.cwd);
      if (p.model) model = String(p.model);
      continue;
    }
    if (!isFinite(ts)) continue;
    const base = { ts, dev, source: 'codex', session, repo };
    const keep = ts >= sinceMs;
    n++;

    if (o.type === 'event_msg') {
      if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) {
        if (keep) out.push({ ...base, uid: `cx:${session}:p${n}`, kind: 'prompt', text: p.message.trim().slice(0, 2000) });
      } else if (p.type === 'agent_message' && typeof p.message === 'string' && p.message.trim()) {
        if (keep) out.push({ ...base, uid: `cx:${session}:a${n}`, kind: 'answer', text: p.message.trim().slice(0, 1500) });
      } else if (p.type === 'token_count' && p.info) {
        const total = p.info.total_token_usage?.total_tokens ?? -2;
        const u = p.info.last_token_usage;
        // The same count is often written twice; only a changed running total is a new call.
        if (u && total !== lastTotal) {
          lastTotal = total;
          const cached = u.cached_input_tokens ?? 0;
          if (keep) {
            out.push({
              ...base, uid: `cx:${session}:t${total}`, kind: 'llm', model: model || 'gpt-5-codex',
              inTok: Math.max(0, (u.input_tokens ?? 0) - cached), cacheRead: cached, outTok: u.output_tokens ?? 0,
            });
          }
        }
      }
      continue;
    }

    if (o.type !== 'response_item') continue;
    if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
      const id = p.call_id ?? p.id;
      if (id) pending.set(String(id), callInfo(p, root));
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
      const call = pending.get(String(p.call_id));
      if (!call) continue;
      pending.delete(String(p.call_id));
      const res = outcome(p.output);
      if (keep) {
        out.push({
          ...base, uid: `cx:${session}:${p.call_id}`, kind: 'tool', tool: call.tool, target: call.target,
          ok: res.ok, text: res.ok ? undefined : res.text.slice(0, 600), size: res.text.length,
        });
      }
    }
  }
  return out;
}
