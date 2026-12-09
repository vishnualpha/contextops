import os from 'node:os';
import path from 'node:path';
import type { Ev } from '../types.js';
import { readJsonl, repoOf, targetOf, walk } from './common.js';

export function claudeDir(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

export function claudeFiles(sinceMs: number, dir = claudeDir()): string[] {
  return walk(dir, (n) => n.endsWith('.jsonl'), sinceMs);
}

/** Text typed by a person, or '' when the "user" line is really tool output or harness chatter. */
function promptText(o: any): string {
  if (o.isMeta || o.isSidechain || o.isCompactSummary || o.isVisibleInTranscriptOnly) return '';
  const c = o.message?.content;
  let text = '';
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some((b: any) => b?.type === 'tool_result')) return '';
    text = c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n');
  }
  text = text.trim();
  if (!text) return '';
  // A slash command shows up wrapped in tags; keep it as "/name args" because it is a real ask.
  const cmd = text.match(/<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/);
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
    const name = cmd[1].startsWith('/') ? cmd[1] : '/' + cmd[1];
    return `${name} ${args ? args[1].trim() : ''}`.trim();
  }
  if (/^<(local-command|system-reminder|task-notification|bash-|user-memory)/.test(text)) return '';
  if (/^(\[Request interrupted|Caveat: The messages below)/.test(text)) return '';
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  return '';
}

/** Parse one Claude Code session log (~/.claude/projects/<project>/<session>.jsonl). */
export function parseClaudeFile(file: string, dev: string, sinceMs = 0): Ev[] {
  const rows = readJsonl(file);
  const out: Ev[] = [];
  // Sub-agent transcripts live under <session>/subagents/; their cost belongs to the parent session.
  const sub = file.includes(`${path.sep}subagents${path.sep}`);
  const session = sub ? path.basename(path.dirname(path.dirname(file))) : path.basename(file, '.jsonl');
  const seenMsg = new Set<string>();
  const pending = new Map<string, { tool: string; target: string }>();
  let answer: { text: string; ts: number; uid: string } | null = null;
  const flush = () => {
    if (answer && answer.ts >= sinceMs && repo) out.push({ ...base(answer.ts), uid: answer.uid, kind: 'answer', text: answer.text.slice(0, 1500) });
    answer = null;
  };
  let repo = '';
  let root = '';
  const base = (ts: number) => ({ ts, dev, source: 'claude-code', session, repo });

  for (const o of rows) {
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const ts = Date.parse(o.timestamp);
    if (!isFinite(ts)) continue;
    if (o.cwd) {
      const info = repoOf(o.cwd);
      repo = info.name;
      root = info.root;
    }
    if (!repo) repo = 'unknown';
    const msg = o.message ?? {};

    if (o.type === 'assistant') {
      const blocks: any[] = Array.isArray(msg.content) ? msg.content : [];
      // One API reply is written as several lines (one per block) that repeat the same usage.
      if (msg.usage && msg.id && !seenMsg.has(msg.id) && msg.model !== '<synthetic>') {
        seenMsg.add(msg.id);
        const u = msg.usage;
        if (ts >= sinceMs) {
          out.push({
            ...base(ts), uid: `cc:${session}:${msg.id}`, kind: 'llm', model: msg.model,
            inTok: u.input_tokens ?? 0, outTok: u.output_tokens ?? 0,
            cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
          });
        }
      }
      for (const b of blocks) {
        if (b?.type === 'tool_use' && b.id) pending.set(b.id, { tool: b.name ?? 'tool', target: targetOf(b.name ?? '', b.input, root) });
        else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim() && !sub && !o.isSidechain) {
          answer = { text: b.text.trim(), ts, uid: `cc:${session}:${o.uuid}:a` };
        }
      }
      continue;
    }

    const blocks: any[] = Array.isArray(msg.content) ? msg.content : [];
    let i = 0;
    for (const b of blocks) {
      if (b?.type !== 'tool_result') continue;
      const call = pending.get(b.tool_use_id);
      if (!call) continue;
      pending.delete(b.tool_use_id);
      if (ts < sinceMs) continue;
      const text = resultText(b.content);
      const failed = b.is_error === true;
      out.push({
        ...base(ts), uid: `cc:${session}:${b.tool_use_id}`, kind: 'tool', tool: call.tool, target: call.target,
        ok: !failed, text: failed ? text.slice(0, 600) : undefined, size: text.length,
      });
      i++;
    }
    if (i || sub) continue;
    const text = promptText(o);
    if (!text) continue;
    flush();
    if (ts >= sinceMs) out.push({ ...base(ts), uid: `cc:${session}:${o.uuid}`, kind: 'prompt', text: text.slice(0, 2000) });
  }
  flush();
  return out;
}
