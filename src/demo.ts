import type { Engine } from './engine.js';
import type { Ev } from './types.js';
import { setStatus } from './recs.js';
import { DAY } from './util.js';

/** Small deterministic random generator, so the demo looks the same every time. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OPUS = 'claude-opus-4-1';
const SONNET = 'claude-sonnet-4-5';
const DEVS = ['asha@example.com', 'ben@example.com', 'chen@example.com', 'dana@example.com'];

class Session {
  evs: Ev[] = [];
  private n = 0;
  constructor(private id: string, private dev: string, private repo: string, private model: string, private t: number, private rand: () => number, private source = 'claude-code') {}

  private ev(kind: Ev['kind'], rest: Partial<Ev>): void {
    this.t += 4000 + Math.floor(this.rand() * 9000);
    this.evs.push({ uid: `demo:${this.id}:${this.n++}`, ts: this.t, dev: this.dev, source: this.source, session: this.id, repo: this.repo, kind, ...rest });
  }
  prompt(text: string): this {
    this.t += 60_000;
    this.ev('prompt', { text });
    return this;
  }
  think(out = 400): this {
    this.ev('llm', { model: this.model, inTok: 800 + Math.floor(this.rand() * 2500), outTok: Math.floor(out * (0.6 + this.rand() * 0.8)), cacheRead: 30_000 + Math.floor(this.rand() * 45_000), cacheWrite: Math.floor(this.rand() * 4000) });
    return this;
  }
  /** One model call that decides on a tool, then the tool call. */
  step(tool: string, target: string, ok = true, err = ''): this {
    this.think(250);
    this.ev('tool', { tool, target, ok, text: ok ? undefined : err, size: 2000 });
    return this;
  }
  read(...files: string[]): this {
    for (const f of files) this.step('Read', f);
    return this;
  }
  answer(text: string): this {
    this.think(500);
    this.ev('answer', { text });
    return this;
  }
}

const NO_TEST = 'Exit code 1\nnpm error Missing script: "test"\nnpm error To see a list of scripts, run:\nnpm error   npm run';
const CORE = ['src/config/env.ts', 'src/middleware/auth.ts', 'src/routes/index.ts', 'package.json', 'README.md'];
const pick = <T>(rand: () => number, xs: T[]): T => xs[Math.floor(rand() * xs.length)];

const TEST_ASKS = ['run the tests and fix whatever is failing', 'Run the tests and fix the failing ones', 'run tests, fix failing tests', 'can you run the tests and fix what is failing?'];
const ENDPOINT_ASKS = ['add a new API endpoint for refunds', 'add a new API endpoint for coupons', 'Add a new api endpoint for order history', 'add new API endpoint for gift cards'];
const AUTH_ASKS = ['how does the auth middleware work?', 'How does auth middleware work here', 'explain how the auth middleware works'];
const AUTH_ANSWER = 'Requests pass through `src/middleware/auth.ts`. It reads the bearer token, verifies it with the key from `src/config/env.ts` (AUTH_PUBLIC_KEY), and attaches `req.user`. Routes opt out by being listed in `PUBLIC_ROUTES` in `src/routes/index.ts`. Tokens expire after 15 minutes; refresh goes through `/auth/refresh`.';
const SMALL_ASKS = ['rename this variable to orderTotal', 'what does formatPrice do?', 'bump the version to 2.4.1', 'add a TODO comment above this function', 'what is the default page size?', 'fix the typo in the header text'];

/** A week of made-up agent traces for a team of four, with the patterns ContextOps looks for. */
export function demoEvents(now: number): { before: Ev[]; after: Ev[]; cut: number } {
  const rand = rng(42);
  const cut = now - 3 * DAY;
  const all: Ev[] = [];
  let sid = 0;
  const at = (daysAgo: number) => now - daysAgo * DAY - rand() * 3 * 3_600_000;
  const open = (dev: string, repo: string, model: string, daysAgo: number, source = 'claude-code') => new Session(`s${++sid}`, dev, repo, model, at(daysAgo), rand, source);
  const done = (s: Session) => all.push(...s.evs);

  for (let d = 6.6; d > 0.2; d -= 0.55) {
    const dev = pick(rand, DEVS.slice(0, 3));
    const s = open(dev, 'checkout-api', OPUS, d);
    const applied = now - d * DAY > cut;
    s.prompt(pick(rand, TEST_ASKS));
    if (applied) {
      // After the team installed the skill: straight to the command that works.
      s.step('Skill', 'run-tests-fix-failing').step('Bash', 'npm run test:unit').read('src/services/pricing.ts').step('Edit', 'src/services/pricing.ts').step('Bash', 'npm run test:unit').answer('Fixed the rounding in pricing.ts; unit tests pass.');
    } else {
      s.read(...CORE).step('Glob', '**/*.test.ts');
      const tries = rand() < 0.45 ? 5 : 2;
      for (let i = 0; i < tries; i++) s.step('Bash', 'npm test', false, NO_TEST);
      s.step('Bash', 'npm run test:unit').read('src/services/pricing.ts', 'src/services/cart.ts', 'test/pricing.test.ts').step('Edit', 'src/services/pricing.ts').step('Bash', 'npm run test:unit');
      if (rand() < 0.5) s.prompt('still failing, check the cart tests too').read('test/cart.test.ts').step('Edit', 'src/services/cart.ts').step('Bash', 'npm run test:unit');
      s.answer('Two tests were failing because of rounding in pricing.ts. Fixed; unit tests pass.');
    }
    done(s);
  }

  for (let d = 6.4; d > 0.3; d -= 0.9) {
    const s = open(pick(rand, DEVS), 'web-app', pick(rand, [OPUS, SONNET]), d);
    s.prompt(pick(rand, ENDPOINT_ASKS)).read('app/api/README.md', 'app/api/orders/route.ts', 'lib/db.ts', 'lib/validate.ts');
    if (rand() < 0.6) s.read('app/api/users/route.ts', 'lib/auth.ts', 'package.json');
    s.step('Write', 'app/api/new/route.ts').step('Bash', 'pnpm lint').step('Bash', 'pnpm test api');
    if (rand() < 0.5) s.prompt('add validation for the request body').step('Edit', 'app/api/new/route.ts').step('Bash', 'pnpm test api');
    s.answer('Added the endpoint with validation and a test.');
    done(s);
  }

  for (let d = 6.2; d > 0.4; d -= 1.1) {
    const s = open(pick(rand, DEVS), 'checkout-api', SONNET, d);
    s.prompt(pick(rand, AUTH_ASKS)).read('src/middleware/auth.ts', 'src/config/env.ts', 'src/routes/index.ts').answer(AUTH_ANSWER);
    done(s);
  }

  for (let d = 6.8; d > 0.1; d -= 0.4) {
    const s = open(pick(rand, DEVS), 'web-app', OPUS, d);
    s.prompt(pick(rand, SMALL_ASKS));
    if (rand() < 0.5) s.read('lib/format.ts');
    s.answer('Done.');
    done(s);
  }

  // A few one-off tasks, including Codex sessions, so the report is not only patterns.
  const ONE_OFFS: [string, string, string[]][] = [
    ['migrate the orders table to add a currency column', 'checkout-api', ['src/db/schema.ts', 'src/db/migrations/README.md']],
    ['the checkout page flickers on load, find out why', 'web-app', ['app/checkout/page.tsx', 'components/Cart.tsx', 'lib/store.ts']],
    ['write a script to backfill missing invoice numbers', 'checkout-api', ['scripts/README.md', 'src/services/invoice.ts']],
    ['upgrade eslint and fix the new warnings', 'web-app', ['package.json', '.eslintrc.json']],
    ['add retry with backoff to the payment client', 'checkout-api', ['src/clients/payment.ts', 'src/config/env.ts']],
  ];
  ONE_OFFS.forEach(([ask, repo, files], i) => {
    const codex = i % 2 === 1;
    const s = open(DEVS[i % DEVS.length], repo, codex ? 'gpt-5-codex' : SONNET, 6 - i * 1.2, codex ? 'codex' : 'claude-code');
    s.prompt(ask).read(...(repo === 'checkout-api' ? CORE.slice(0, 3) : []), ...files);
    for (let k = 0; k < 3 + Math.floor(rand() * 4); k++) s.step('Edit', pick(rand, files)).step('Bash', repo === 'web-app' ? 'pnpm test' : 'npm run test:unit');
    s.answer('Done, tests pass.');
    done(s);
  });

  const inWindow = all.filter((e) => e.ts > now - 7 * DAY + 60_000 && e.ts < now);
  return { before: inWindow.filter((e) => e.ts <= cut), after: inWindow.filter((e) => e.ts > cut), cut };
}

/**
 * Load the demo week. It is replayed in two parts so one recommendation can be shown through its
 * whole life: found, applied three days ago, and verified against what happened since.
 */
export function seedDemo(engine: Engine, now = Date.now()): { events: number; applied: string } {
  const { before, after, cut } = demoEvents(now);
  let added = engine.ingest('demo', before, [], cut);
  const first = engine.refresh(cut);
  const skill = first.recs.find((r) => r.kind === 'skill' && r.repo === 'checkout-api');
  if (skill) setStatus(engine.store, skill.id, 'applied', 'asha@example.com', cut);
  added += engine.ingest('demo', after, [], now);
  engine.markDirty();
  engine.refresh(now);
  return { events: added, applied: skill?.title ?? '' };
}
