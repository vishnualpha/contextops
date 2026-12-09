import type { LlmConfig } from './config.js';
import type { Rec } from './types.js';
import { hash } from './util.js';

const SYSTEM = `You edit instruction files that AI coding agents read before they work in a repository.
Rewrite the draft you are given so an agent can follow it quickly.
Rules:
- Keep every fact: every file path, command, number and error message stays, unchanged.
- Do not invent steps, files, commands or fixes that are not in the draft.
- Keep the HTML comment line that contains "contextops:rec=" exactly as it is.
- If the draft starts with YAML frontmatter (--- ... ---), keep its keys; you may improve the description value, on one line.
- Plain, direct sentences. No filler, no praise, no closing summary.
- Output only the file content. No code fence around it.`;

const EXTRA: Partial<Record<Rec['kind'], string>> = {
  skill: 'This is a SKILL.md. Turn the recorded steps into a short procedure with the reason for each step where it is obvious from the draft.',
  issue: 'This is a pitfall note. If the draft says no fix is known, you may add one likely fix on its own line, starting with "Suggested (unverified):".',
  context: 'This is a repo context file. Group the "Start here" files by area when the paths make the grouping obvious. Tighten the answers to repeated questions without changing what they say.',
};

export async function chat(cfg: LlmConfig, system: string, user: string, timeoutMs = 90_000): Promise<string> {
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature: 0.2 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j: any = await res.json();
  const text = j?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('LLM returned no text');
  return text;
}

/**
 * Polish one generated file. Returns null when the model's answer breaks the rules we can
 * check (lost the marker, lost the frontmatter), so the plain template stays in use.
 */
export async function polish(cfg: LlmConfig, rec: Rec): Promise<string | null> {
  const raw = await chat(cfg, `${SYSTEM}\n${EXTRA[rec.kind] ?? ''}`, rec.artifact);
  const text = raw.trim().replace(/^```[a-z]*\n([\s\S]*?)\n```$/, '$1').trim() + '\n';
  if (!text.includes(`contextops:rec=${rec.id}`)) return null;
  if (rec.artifact.startsWith('---') && !text.startsWith('---')) return null;
  return text;
}

/** Embed a batch of texts with an OpenAI-compatible /embeddings endpoint. Order is preserved. */
export async function embed(cfg: LlmConfig, texts: string[], timeoutMs = 60_000): Promise<Float32Array[]> {
  const res = await fetch(`${cfg.baseUrl}/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
    body: JSON.stringify({ model: cfg.embedModel, input: texts }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Embeddings ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j: any = await res.json();
  const rows: any[] = Array.isArray(j?.data) ? [...j.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
  if (rows.length !== texts.length || rows.some((r) => !Array.isArray(r.embedding) || !r.embedding.length)) throw new Error('Embeddings endpoint returned an unexpected shape');
  return rows.map((r) => Float32Array.from(r.embedding));
}

export const needsPolish = (rec: Rec): boolean => rec.status === 'open' && !!rec.artifact && rec.llmSrcHash !== hash(rec.artifact);
