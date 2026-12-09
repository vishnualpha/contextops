#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { Engine } from './engine.js';
import { createServer } from './server.js';
import { collectLocal, pushEvents, scanArtifacts, whoAmI } from './collect/index.js';
import { repoOf } from './collect/common.js';
import { markdownReport } from './report.js';
import { seedDemo } from './demo.js';
import { pricesFromModelsDev } from './prices.js';
import { DAY, usd } from './util.js';

const HELP = `contextops - team context for coding agents

Usage: contextops <command> [options]

  serve                Start the server and dashboard.
      --port <n>         Port (default 4319)
      --token <t>        Team token required from collectors and the dashboard
      --collect          Also read this machine's own agent logs every 10 minutes
  push                 Send this machine's agent logs to a team server.
      --server <url>     Server address (or CONTEXTOPS_SERVER)
      --token <t>        Team token (or CONTEXTOPS_TOKEN)
      --dev <name>       Who you are (default: git user.email)
      --days <n>         How far back to read (default 7)
      --watch <minutes>  Keep running and push on this interval
  pull                 Write the skills and context files for the current repo into it.
      --server <url>     Server address; omit to use local data
      --dry-run          Show what would be written
  report               Print the team report as Markdown.
      --server <url>     Server address; omit to use local data
  env                  Print the settings that make Claude Code and Codex send telemetry here.
      --server <url>
  demo                 Load a made-up week of traces so you can look around.
  prices sync          Download current model prices from models.dev.

Common options: --data <dir> (default ~/.contextops)
Optional LLM: set CONTEXTOPS_LLM_BASE_URL, CONTEXTOPS_LLM_MODEL and CONTEXTOPS_LLM_API_KEY
(any OpenAI-compatible endpoint). Without it everything still works; files are plainer.
`;

function parseArgs(argv: string[]): { cmd: string[]; opt: Record<string, string | true> } {
  const cmd: string[] = [];
  const opt: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      cmd.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 0) opt[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opt[a.slice(2)] = argv[++i];
    else opt[a.slice(2)] = true;
  }
  return { cmd, opt };
}

const { cmd, opt } = parseArgs(process.argv.slice(2));
const flag = (k: string): string | undefined => (typeof opt[k] === 'string' ? (opt[k] as string) : undefined);
const cfg = loadConfig({
  dataDir: flag('data'),
  port: flag('port') ? Number(flag('port')) : undefined,
  token: flag('token'),
});
const server = flag('server') ?? process.env.CONTEXTOPS_SERVER ?? '';
const stateFile = path.join(cfg.dataDir, 'push-state.json');

async function getJson(route: string): Promise<any> {
  const res = await fetch(server.replace(/\/+$/, '') + route, { headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {} });
  if (!res.ok) throw new Error(`${route} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
  return route.endsWith('.md') ? res.text() : res.json();
}

function readState(): Record<string, Record<string, string>> {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

/** Read local logs and hand them to a team server, or to the local database when there is none. */
async function collectOnce(engine: Engine | null): Promise<void> {
  const dev = whoAmI(flag('dev'));
  const days = Math.max(1, Number(flag('days') ?? cfg.retentionDays));
  const key = engine ? 'local' : server;
  const state = readState();
  const { events, files, counts } = collectLocal(dev, Date.now() - days * DAY, state[key] ?? {});
  const artifacts = scanArtifacts();
  const added = engine ? engine.ingest(dev, events, artifacts) : await pushEvents(server, cfg.token, dev, events, artifacts);
  state[key] = { ...(state[key] ?? {}), ...files };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const parts = Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`);
  console.log(`${new Date().toISOString().slice(11, 19)} ${dev}: ${events.length} events read (${parts.join(', ') || 'nothing new'}), ${added} new${artifacts.length ? `, ${artifacts.length} installed file(s) reported` : ''}`);
}

async function main(): Promise<void> {
  switch (cmd[0]) {
    case 'serve': {
      const engine = new Engine(cfg);
      const srv = createServer(engine);
      srv.listen(cfg.port, () => {
        console.log(`ContextOps is running: http://localhost:${cfg.port}`);
        console.log(`Data: ${cfg.dataDir} · keeps ${cfg.retentionDays} days of traces · LLM: ${cfg.llm ? cfg.llm.model : 'off (templates)'}${cfg.token ? ' · token required' : ' · no token set'}`);
      });
      // Proactive: re-analyse and expire old traces on a timer even when nobody opens the dashboard.
      const tick = async () => {
        try {
          if (opt.collect) await collectOnce(engine);
          engine.markDirty();
          engine.refresh();
          await engine.polishSome();
        } catch (err) {
          console.error('background pass failed:', (err as Error).message);
        }
      };
      void tick();
      setInterval(tick, 10 * 60_000);
      const stop = () => {
        srv.close();
        engine.close();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }

    case 'push': {
      if (!server) throw new Error('push needs --server <url> (or CONTEXTOPS_SERVER)');
      await collectOnce(null);
      const every = Number(flag('watch') ?? 0);
      if (every > 0) setInterval(() => void collectOnce(null).catch((e) => console.error(e.message)), every * 60_000);
      return;
    }

    case 'pull': {
      const info = repoOf(process.cwd());
      let files: { id: string; kind: string; title: string; path: string; content: string; scope: string }[];
      if (server) files = (await getJson(`/api/files?repo=${encodeURIComponent(info.name)}`)).files;
      else {
        const engine = new Engine(cfg);
        engine.refresh();
        files = engine.store.recs().filter((r) => (r.repo === info.name || r.repo === '*') && r.status !== 'gone' && r.status !== 'dismissed' && r.artifact)
          .map((r) => ({ id: r.id, kind: r.kind, title: r.title, path: r.artifactPath, content: r.artifactLlm ?? r.artifact, scope: r.repo }));
        engine.close();
      }
      if (!files.length) {
        console.log(`Nothing to pull for "${info.name}" yet.`);
        return;
      }
      const root = info.root || process.cwd();
      // Skills and the context file are whole files. Pitfall and routing notes are short sections
      // that belong together, so they go into one file the agent instructions can point at.
      const notes = files.filter((f) => f.path === 'CLAUDE.md');
      const whole = files.filter((f) => f.path !== 'CLAUDE.md');
      const out: [string, string][] = whole.map((f) => [f.path, f.content]);
      if (notes.length) out.push(['CONTEXTOPS-NOTES.md', `# Notes from ContextOps for ${info.name}\n\n${notes.map((n) => n.content.trim()).join('\n\n')}\n`]);
      for (const [rel, content] of out) {
        const target = path.join(root, rel);
        if (opt['dry-run']) {
          console.log(`would write ${rel} (${content.length} chars)`);
          continue;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
        console.log(`wrote ${rel}`);
      }
      if (!opt['dry-run']) {
        console.log('\nPoint your agent at them once. Add these lines to CLAUDE.md (Claude Code) or AGENTS.md (Codex, Cursor):');
        for (const [rel] of out.filter(([r]) => !r.includes('skills/'))) console.log(`  @${rel}`);
        console.log('Skills under .claude/skills/ are picked up by Claude Code on their own.');
      }
      return;
    }

    case 'report': {
      if (server) {
        console.log(await getJson('/report.md'));
        return;
      }
      const engine = new Engine(cfg);
      console.log(markdownReport(engine.refresh()));
      engine.close();
      return;
    }

    case 'env': {
      const url = (server || `http://localhost:${cfg.port}`).replace(/\/+$/, '');
      const auth = cfg.token ? `Authorization=Bearer ${cfg.token}` : '';
      console.log(`# Claude Code: add to your shell profile, or to "env" in .claude/settings.json
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_ENDPOINT=${url}
export OTEL_LOG_USER_PROMPTS=1
export OTEL_LOG_TOOL_DETAILS=1
export OTEL_RESOURCE_ATTRIBUTES="contextops.repo=$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")"${auth ? `\nexport OTEL_EXPORTER_OTLP_HEADERS="${auth}"` : ''}

# Codex CLI: add to ~/.codex/config.toml
[otel]
log_user_prompt = true
[otel.exporter.otlp-http]
endpoint = "${url}/v1/logs"
protocol = "json"${cfg.token ? `\nheaders = { Authorization = "Bearer ${cfg.token}" }` : ''}

# Richer data (file reads, errors, answers) comes from the session logs instead of telemetry:
#   contextops push --server ${url}${cfg.token ? ' --token ' + cfg.token : ''} --watch 30`);
      return;
    }

    case 'demo': {
      const engine = new Engine(cfg);
      const r = seedDemo(engine);
      const s = engine.refresh();
      console.log(`Loaded ${r.events} demo events: ${s.totals.tasks} tasks, ${usd(s.totals.cost)} spend, ${s.recs.length} recommendations.`);
      console.log('Now run: contextops serve');
      engine.close();
      return;
    }

    case 'prices': {
      if (cmd[1] !== 'sync') throw new Error('usage: contextops prices sync');
      const res = await fetch('https://models.dev/api.json');
      if (!res.ok) throw new Error(`models.dev -> ${res.status}`);
      const table = pricesFromModelsDev(await res.json());
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      fs.writeFileSync(path.join(cfg.dataDir, 'prices.json'), JSON.stringify(table, null, 1));
      console.log(`Saved prices for ${Object.keys(table).length} models to ${path.join(cfg.dataDir, 'prices.json')}`);
      return;
    }

    default:
      console.log(HELP);
      if (cmd[0] && cmd[0] !== 'help') process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('contextops:', err instanceof Error ? err.message : err);
  process.exit(1);
});
