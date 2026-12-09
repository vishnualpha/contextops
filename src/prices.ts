import fs from 'node:fs';
import path from 'node:path';
import type { Ev } from './types.js';

/** USD per 1M tokens. */
export interface Price {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
}

const p = (i: number, o: number, cr = i * 0.1, cw = i * 1.25): Price => ({ in: i, out: o, cacheRead: cr, cacheWrite: cw });

/**
 * Built-in fallback prices, matched by pattern, first match wins. These are approximate list
 * prices and will drift. Run `contextops prices sync` (pulls models.dev) or edit prices.json in
 * the data directory for exact numbers. Sources that report cost themselves always win.
 */
const BUILTIN: [RegExp, Price][] = [
  [/opus-4-[5-9]|opus-[5-9]/, p(5, 25)],
  [/opus/, p(15, 75)],
  [/sonnet/, p(3, 15)],
  [/haiku-3|3-5-haiku|3-haiku/, p(0.8, 4)],
  [/haiku/, p(1, 5)],
  [/gpt-5[\w.-]*nano/, p(0.05, 0.4, 0.005, 0.05)],
  [/gpt-5[\w.-]*mini/, p(0.25, 2, 0.025, 0.25)],
  [/gpt-5/, p(1.25, 10, 0.125, 1.25)],
  [/gpt-4\.1-nano/, p(0.1, 0.4, 0.025, 0.1)],
  [/gpt-4\.1-mini/, p(0.4, 1.6, 0.1, 0.4)],
  [/gpt-4\.1/, p(2, 8, 0.5, 2)],
  [/gpt-4o-mini/, p(0.15, 0.6, 0.075, 0.15)],
  [/gpt-4o/, p(2.5, 10, 1.25, 2.5)],
  [/o4-mini|o3-mini/, p(1.1, 4.4, 0.275, 1.1)],
  [/^o3|\/o3/, p(2, 8, 0.5, 2)],
  [/gemini[\w.-]*flash-lite/, p(0.1, 0.4, 0.01, 0.1)],
  [/gemini[\w.-]*flash/, p(0.3, 2.5, 0.03, 0.3)],
  [/gemini/, p(1.25, 10, 0.125, 1.25)],
];

/** "Simple work could have gone here instead." Pattern of the expensive model -> cheaper sibling. */
const CHEAPER: [RegExp, string][] = [
  [/opus/, 'claude-sonnet'],
  [/sonnet/, 'claude-haiku'],
  [/gpt-5(?![\w.-]*(mini|nano))/, 'gpt-5-mini'],
  [/gpt-4\.1(?!-(mini|nano))/, 'gpt-4.1-mini'],
  [/gpt-4o(?!-mini)/, 'gpt-4o-mini'],
  [/^o3(?!-mini)/, 'o4-mini'],
  [/gemini[\w.-]*pro/, 'gemini-flash'],
];

export class Prices {
  private exact = new Map<string, Price>();
  /** Models we had to guess a price for. Shown on the dashboard so nobody trusts a made-up number. */
  unpriced = new Set<string>();

  constructor(dataDir?: string) {
    if (!dataDir) return;
    const file = path.join(dataDir, 'prices.json');
    if (!fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Partial<Price>>;
      for (const [id, v] of Object.entries(raw)) {
        if (typeof v?.in !== 'number' || typeof v?.out !== 'number') continue;
        this.exact.set(id.toLowerCase(), p(v.in, v.out, v.cacheRead, v.cacheWrite));
      }
    } catch {
      /* a broken prices.json must not stop the server; built-ins still apply */
    }
  }

  lookup(model: string | undefined): Price | null {
    if (!model) return null;
    const m = model.toLowerCase();
    const hit = this.exact.get(m) ?? this.exact.get(m.replace(/^[\w-]+\//, ''));
    if (hit) return hit;
    for (const [re, price] of BUILTIN) if (re.test(m)) return price;
    return null;
  }

  /** Cost of one LLM call in USD. */
  cost(ev: Ev): number {
    if (typeof ev.cost === 'number') return ev.cost;
    const price = this.lookup(ev.model);
    if (!price) {
      if (ev.model) this.unpriced.add(ev.model);
      return 0;
    }
    return (
      ((ev.inTok ?? 0) * price.in +
        (ev.outTok ?? 0) * price.out +
        (ev.cacheRead ?? 0) * price.cacheRead +
        (ev.cacheWrite ?? 0) * price.cacheWrite) /
      1e6
    );
  }

  /** A cheaper sibling for this model and how much of the cost it would keep (0..1), or null. */
  cheaper(model: string): { model: string; ratio: number } | null {
    const m = model.toLowerCase();
    const own = this.lookup(m);
    if (!own || own.out <= 0) return null;
    for (const [re, sibling] of CHEAPER) {
      if (!re.test(m)) continue;
      const sp = this.lookup(sibling);
      if (!sp || sp.out >= own.out) return null;
      // Output and input prices fall by about the same factor; average the two.
      const ratio = (sp.out / own.out + sp.in / own.in) / 2;
      return { model: sibling, ratio };
    }
    return null;
  }
}

/**
 * Turn the models.dev catalogue (https://models.dev/api.json) into a prices.json map.
 * Shape there: { provider: { models: { id: { cost: { input, output, cache_read, cache_write } } } } }.
 */
export function pricesFromModelsDev(api: unknown): Record<string, Price> {
  const out: Record<string, Price> = {};
  if (!api || typeof api !== 'object') return out;
  for (const provider of Object.values(api as Record<string, any>)) {
    const models = provider?.models;
    if (!models || typeof models !== 'object') continue;
    for (const [id, m] of Object.entries(models as Record<string, any>)) {
      const c = m?.cost;
      if (typeof c?.input !== 'number' || typeof c?.output !== 'number') continue;
      const key = id.toLowerCase();
      // The same model is listed under several providers; keep the first (direct) listing.
      if (out[key]) continue;
      out[key] = p(c.input, c.output, typeof c.cache_read === 'number' ? c.cache_read : undefined, typeof c.cache_write === 'number' ? c.cache_write : undefined);
    }
  }
  return out;
}
