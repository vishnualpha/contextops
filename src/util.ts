import { createHash } from 'node:crypto';

export const DAY = 86_400_000;

export const hash = (s: string, n = 12): string => createHash('sha1').update(s).digest('hex').slice(0, n);

export function clip(s: string | undefined | null, n: number): string {
  if (!s) return '';
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

export function usd(n: number): string {
  if (!isFinite(n)) return '$0';
  if (Math.abs(n) >= 100) return '$' + n.toFixed(0);
  if (Math.abs(n) >= 1) return '$' + n.toFixed(2);
  return '$' + n.toFixed(3);
}

export function countBy<T>(items: Iterable<T>, key: (t: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) {
    const k = key(it);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

export function top<K>(m: Map<K, number>, n: number): [K, number][] {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
export const avg = (xs: number[]): number => (xs.length ? sum(xs) / xs.length : 0);

/** Value at the given quantile (0..1) of an unsorted list. */
export function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
}

export const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return isFinite(n) ? n : 0;
};
