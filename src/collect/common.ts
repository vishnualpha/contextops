import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface RepoInfo {
  name: string;
  root: string;
}

const repoCache = new Map<string, RepoInfo>();

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 }).trim();
  } catch {
    return '';
  }
}

/**
 * Name a working directory the same way on every developer's machine: the name of the git
 * remote when there is one, so "/Users/a/code/api" and "/home/b/work/api" are the same repo.
 */
export function repoOf(cwd: string | undefined): RepoInfo {
  if (!cwd) return { name: 'unknown', root: '' };
  const hit = repoCache.get(cwd);
  if (hit) return hit;
  let info: RepoInfo = { name: path.basename(cwd) || 'unknown', root: cwd };
  if (fs.existsSync(cwd)) {
    const root = git(cwd, ['rev-parse', '--show-toplevel']);
    if (root) {
      const remote = git(cwd, ['config', '--get', 'remote.origin.url']);
      const m = remote.match(/([^/:]+?)(?:\.git)?\/?$/);
      info = { name: (remote && m ? m[1] : path.basename(root)) || 'unknown', root };
    }
  }
  repoCache.set(cwd, info);
  return info;
}

/** Path relative to the repo root when it is inside the repo, so file names line up across machines. */
export function relTo(root: string, file: string): string {
  if (!file) return '';
  if (root && path.isAbsolute(file)) {
    const rel = path.relative(root, file);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  return file;
}

/** All files under dir (recursive) that match and were modified at or after sinceMs. */
export function walk(dir: string, match: (name: string) => boolean, sinceMs: number, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, match, sinceMs, out);
    else if (e.isFile() && match(e.name)) {
      try {
        if (fs.statSync(full).mtimeMs >= sinceMs) out.push(full);
      } catch {
        /* file vanished between listing and stat */
      }
    }
  }
  return out;
}

export function readJsonl(file: string): any[] {
  const rows: any[] = [];
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return rows;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* a half-written last line is normal while a session is live */
    }
  }
  return rows;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'str_replace_editor', 'edit_file', 'write_file', 'search_replace', 'create_file']);
const READ_TOOLS = new Set(['Read', 'View', 'read_file', 'view_file']);
export const isEdit = (tool: string): boolean => EDIT_TOOLS.has(tool);
export const isRead = (tool: string): boolean => READ_TOOLS.has(tool);

/** What a tool call acted on, as one short string. */
export function targetOf(tool: string, input: any, root: string): string {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input.slice(0, 200) : '';
  const file = input.file_path ?? input.path ?? input.notebook_path ?? input.target_file ?? input.filePath;
  if (typeof file === 'string' && (isEdit(tool) || isRead(tool))) return relTo(root, file);
  if (typeof input.command === 'string') return input.command.slice(0, 300);
  if (Array.isArray(input.command)) return shellCommand(input.command).slice(0, 300);
  for (const k of ['pattern', 'query', 'url', 'skill', 'description', 'prompt']) {
    if (typeof input[k] === 'string') return input[k].slice(0, 200);
  }
  if (typeof file === 'string') return relTo(root, file);
  const first = Object.values(input).find((v) => typeof v === 'string') as string | undefined;
  return first ? first.slice(0, 200) : '';
}

/** ["bash","-lc","npm test"] -> "npm test" */
export function shellCommand(argv: unknown[]): string {
  const parts = argv.map(String);
  if (parts.length >= 3 && /(^|\/)(ba|z|k)?sh$/.test(parts[0]) && /^-[a-z]*c$/.test(parts[1])) return parts.slice(2).join(' ');
  return parts.join(' ');
}

/** Repo roots seen while parsing logs, so the collector can look for generated files in them. */
export function knownRepos(): RepoInfo[] {
  const byRoot = new Map<string, RepoInfo>();
  for (const info of repoCache.values()) if (info.root && fs.existsSync(info.root)) byRoot.set(info.root, info);
  return [...byRoot.values()];
}
