import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Ev } from '../types.js';
import { repoOf, targetOf } from './common.js';

/**
 * EXPERIMENTAL. Cursor keeps chats in an undocumented SQLite file (state.vscdb) whose layout has
 * changed between versions. This reads the layout used by recent versions (composerData:* and
 * bubbleId:* rows in cursorDiskKV). It gets prompts, answers, tool calls and errors; token counts
 * are only there when Cursor recorded them, so Cursor cost is often incomplete.
 */
export function cursorDb(): string {
  if (process.env.CONTEXTOPS_CURSOR_DB) return process.env.CONTEXTOPS_CURSOR_DB;
  const home = os.homedir();
  const base =
    process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Cursor')
    : process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Cursor')
    : path.join(home, '.config', 'Cursor');
  return path.join(base, 'User', 'globalStorage', 'state.vscdb');
}

const time = (v: unknown): number => {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return isFinite(t) ? t : NaN;
  }
  return NaN;
};

function fileUriPath(uri: unknown): string {
  if (typeof uri !== 'string') return '';
  try {
    return uri.startsWith('file://') ? decodeURIComponent(new URL(uri).pathname) : uri;
  } catch {
    return '';
  }
}

export function parseCursorDb(file: string, dev: string, sinceMs = 0): Ev[] {
  const out: Ev[] = [];
  if (!fs.existsSync(file)) return out;
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  let db: InstanceType<typeof DatabaseSync>;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    return out;
  }
  try {
    const composers = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all() as any[];
    const bubbleStmt = db.prepare('SELECT key, value FROM cursorDiskKV WHERE key LIKE ?');
    for (const row of composers) {
      let c: any;
      try {
        c = JSON.parse(String(row.value));
      } catch {
        continue;
      }
      const id: string = c?.composerId ?? String(row.key).slice('composerData:'.length);
      const started = time(c?.createdAt);
      const updated = time(c?.lastUpdatedAt ?? c?.createdAt);
      if (!isFinite(started) || (isFinite(updated) ? updated : started) < sinceMs) continue;

      const byId = new Map<string, any>();
      for (const b of bubbleStmt.all(`bubbleId:${id}:%`) as any[]) {
        try {
          const j = JSON.parse(String(b.value));
          byId.set(j?.bubbleId ?? String(b.key).split(':')[2], j);
        } catch {
          /* skip unreadable bubble */
        }
      }
      const order: string[] = Array.isArray(c?.fullConversationHeadersOnly) ? c.fullConversationHeadersOnly.map((h: any) => h?.bubbleId).filter(Boolean) : [...byId.keys()];
      // Older layouts keep the bubbles inline.
      if (!byId.size && Array.isArray(c?.conversation)) {
        for (const b of c.conversation) if (b?.bubbleId) byId.set(b.bubbleId, b);
        order.push(...byId.keys());
      }

      let repo = 'cursor';
      let root = '';
      let ts = started;
      const model: string = c?.modelConfig?.modelName ?? '';
      for (const bid of order) {
        const b = byId.get(bid);
        if (!b) continue;
        const bt = time(b.createdAt ?? b.timingInfo?.clientStartTime);
        ts = isFinite(bt) ? bt : ts + 1000;
        const ws = fileUriPath(Array.isArray(b.workspaceUris) ? b.workspaceUris[0] : undefined);
        if (ws) {
          const info = repoOf(ws);
          repo = info.name;
          root = info.root;
        }
        if (ts < sinceMs) continue;
        const base = { ts, dev, source: 'cursor', session: id, repo };
        const text = typeof b.text === 'string' ? b.text.trim() : '';
        const tool = b.toolFormerData;

        if (b.type === 1) {
          if (text) out.push({ ...base, uid: `cu:${id}:${bid}`, kind: 'prompt', text: text.slice(0, 2000) });
          continue;
        }
        if (tool?.name) {
          let input: any = tool.params ?? tool.rawArgs;
          if (typeof input === 'string') {
            try {
              input = JSON.parse(input);
            } catch {
              input = { command: input };
            }
          }
          const failed = tool.status === 'error' || tool.status === 'failed';
          const result = typeof tool.result === 'string' ? tool.result : '';
          const name = /terminal|run_command|shell/i.test(tool.name) ? 'Bash' : /read_file/i.test(tool.name) ? 'Read' : /edit|write|replace|create_file/i.test(tool.name) ? 'Edit' : tool.name;
          out.push({
            ...base, uid: `cu:${id}:${bid}:t`, kind: 'tool', tool: name, target: targetOf(name, input, root),
            ok: !failed, text: failed ? result.slice(0, 600) : undefined, size: result.length,
          });
        } else if (text) {
          out.push({ ...base, uid: `cu:${id}:${bid}:a`, kind: 'answer', text: text.slice(0, 1500) });
        }
        const tc = b.tokenCount;
        if (tc && ((tc.inputTokens ?? 0) > 0 || (tc.outputTokens ?? 0) > 0)) {
          out.push({
            ...base, uid: `cu:${id}:${bid}:l`, kind: 'llm', model: b.modelInfo?.modelName ?? model ?? '',
            inTok: tc.inputTokens ?? 0, outTok: tc.outputTokens ?? 0,
          });
        }
      }
    }
  } catch {
    /* unknown layout: return what we have */
  } finally {
    db.close();
  }
  return out;
}
