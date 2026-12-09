import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Ev, IngestBody } from '../types.js';
import { scrub } from '../scrub.js';
import { claudeFiles, parseClaudeFile } from './claude.js';
import { codexFiles, parseCodexFile } from './codex.js';
import { cursorDb, parseCursorDb } from './cursor.js';


export function whoAmI(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.CONTEXTOPS_DEV) return process.env.CONTEXTOPS_DEV;
  try {
    const email = execFileSync('git', ['config', '--global', 'user.email'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (email) return email;
  } catch {
    /* no git identity */
  }
  return os.userInfo().username;
}

export interface CollectResult {
  events: Ev[];
  files: Record<string, string>;
  counts: Record<string, number>;
}

/**
 * Read this machine's agent logs for the window. `skip` maps file -> "mtime:size" from the last
 * run; unchanged files are not read again.
 */
export function collectLocal(dev: string, sinceMs: number, skip: Record<string, string> = {}): CollectResult {
  const events: Ev[] = [];
  const files: Record<string, string> = {};
  const counts: Record<string, number> = { 'claude-code': 0, codex: 0, cursor: 0 };
  const changed = (file: string): boolean => {
    try {
      const st = fs.statSync(file);
      files[file] = `${Math.floor(st.mtimeMs)}:${st.size}`;
    } catch {
      return false;
    }
    return skip[file] !== files[file];
  };
  const add = (source: string, evs: Ev[]) => {
    for (const e of evs) {
      e.text = scrub(e.text);
      e.target = scrub(e.target);
      events.push(e);
    }
    counts[source] += evs.length;
  };
  for (const f of claudeFiles(sinceMs)) if (changed(f)) add('claude-code', parseClaudeFile(f, dev, sinceMs));
  for (const f of codexFiles(sinceMs)) if (changed(f)) add('codex', parseCodexFile(f, dev, sinceMs));
  const cdb = cursorDb();
  if (fs.existsSync(cdb) && changed(cdb)) add('cursor', parseCursorDb(cdb, dev, sinceMs));
  return { events, files, counts };
}

export async function post(server: string, token: string, route: string, body: unknown): Promise<any> {
  const res = await fetch(server.replace(/\/+$/, '') + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** Send events in batches so one huge week does not become one huge request. */
export async function pushEvents(server: string, token: string, dev: string, events: Ev[]): Promise<number> {
  let added = 0;
  const size = 2000;
  for (let i = 0; i < Math.max(events.length, 1); i += size) {
    const body: IngestBody = { dev, events: events.slice(i, i + size) };
    added += (await post(server, token, '/api/ingest', body)).added ?? 0;
  }
  return added;
}
