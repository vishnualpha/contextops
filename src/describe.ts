import fs from 'node:fs';
import path from 'node:path';
import { clip } from './util.js';

const sentence = (s: string): string => clip(s.replace(/\s+/g, ' ').replace(/^[\s*#/!-]+/, '').split(/(?<=[.!?])\s/)[0] ?? '', 150).replace(/[.\s]+$/, '');

/** The comment a file opens with, in the common comment styles. */
function leadingComment(src: string): string {
  const body = src.replace(/^#!.*\n/, '').replace(/^\s*(['"])use \w+\1;?\s*\n/, '').trimStart();
  const block = body.match(/^\/\*\*?([\s\S]*?)\*\//);
  if (block) return sentence(block[1].split('\n').map((l) => l.replace(/^\s*\*\s?/, '')).filter((l) => l.trim() && !l.trim().startsWith('@')).join(' '));
  const doc = body.match(/^(?:[rbu]?)("""|''')([\s\S]*?)\1/);
  if (doc) return sentence(doc[2]);
  const lines: string[] = [];
  for (const l of body.split('\n')) {
    const m = l.match(/^\s*(?:\/\/+|#(?!!)|--)\s?(.*)$/);
    if (!m) break;
    lines.push(m[1]);
  }
  const text = lines.filter((l) => !/^(eslint|ts-|@ts-|prettier|pylint|type:|copyright|license|spdx)/i.test(l.trim())).join(' ');
  return text.trim().length > 8 ? sentence(text) : '';
}

/** The top-level things a file defines, read off its declarations. */
function definitions(src: string): string[] {
  const names: string[] = [];
  const patterns = [
    /^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm,
    /^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/gm,
    /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/gm,
    /^(?:public|export)\s+(?:final\s+|abstract\s+)?(?:class|interface|record|enum)\s+([A-Za-z_]\w*)/gm,
  ];
  for (const re of patterns) for (const m of src.matchAll(re)) if (!m[1].startsWith('_') && !names.includes(m[1])) names.push(m[1]);
  return names;
}

/**
 * One line on what a file is for, worked out from the file itself. Runs on the developer's
 * machine during `contextops pull`; nothing it reads is sent anywhere.
 */
export function describeFile(file: string): string {
  let src: string;
  try {
    if (fs.statSync(file).size > 400_000) return '';
    src = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  if (src.includes('\u0000')) return '';
  const name = path.basename(file).toLowerCase();

  if (name === 'package.json') {
    try {
      const j = JSON.parse(src);
      const scripts = Object.keys(j.scripts ?? {});
      return clip(`${j.description ? sentence(j.description) + '; ' : ''}${scripts.length ? `scripts: ${scripts.slice(0, 8).join(', ')}${scripts.length > 8 ? ` and ${scripts.length - 8} more` : ''}` : 'package manifest'}`, 200);
    } catch {
      return '';
    }
  }
  if (/\.(md|mdx|rst|txt)$/.test(name)) {
    const lines = src.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('<!--') && !/^[=\-#]+$/.test(l) && !l.startsWith('!['));
    const first = lines[0]?.replace(/^#+\s*/, '') ?? '';
    const next = lines.slice(1).find((l) => !l.startsWith('#') && l.length > 20);
    return clip(next ? `${first}: ${sentence(next)}` : first, 200);
  }
  if (/\.(json|ya?ml|toml|ini|env|lock)$/.test(name)) return '';

  const comment = leadingComment(src);
  const defs = definitions(src);
  const list = defs.length ? `defines ${defs.slice(0, 6).join(', ')}${defs.length > 6 ? ` and ${defs.length - 6} more` : ''}` : '';
  return clip([comment, list].filter(Boolean).join('; '), 240);
}

/**
 * Add what each listed file is for to a generated context file. The server only knows which
 * files get opened; the descriptions come from the developer's own checkout.
 */
export function enrichContext(markdown: string, root: string): { text: string; described: number } {
  let described = 0;
  const text = markdown.replace(/^- `([^`]+)` — (read in \d+ of \d+ sessions)$/gm, (line, file: string, stat: string) => {
    const full = path.resolve(root, file);
    if (!full.startsWith(path.resolve(root) + path.sep)) return line;
    const what = describeFile(full);
    if (!what) return line;
    described++;
    return `- \`${file}\` — ${what} (${stat})`;
  });
  return { text, described };
}
