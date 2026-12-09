# ContextOps

ContextOps reads the traces your team's coding agents already produce and tells you three things:
what each task cost, why it cost that much, and what to put in the repo so the next run costs less.

![A developer pushes traces, the dashboard shows avoidable spend and generated files, the files are pulled into the repo, and a later push shows the fix working](docs/walkthrough.gif)

It runs as one small process with one SQLite file. No other services, no runtime dependencies,
and it works without an LLM.

## What it does

For every task it shows the developer, what they were trying to do, how many prompts it took,
what it cost, and the single biggest thing that would have made it cheaper.

Across the team it finds patterns and turns each one into a file you can drop into the repo:

| It notices | It generates |
| --- | --- |
| The same ask from several people | A `SKILL.md`, built from the cheapest run that worked |
| Files every session re-reads, commands everyone runs, questions that keep coming back | A repo context file, `CONTEXTOPS.md` |
| An error agents keep hitting | A pitfall note with the command that worked right after |
| An agent retrying a call that already failed | A short "stop and change approach" note |
| Small asks sent to an expensive model | A routing recommendation with the saving |

Then it checks its own advice. When a generated file shows up in a repo, the recommendation is
marked applied, and the number it was meant to move is measured again on what happened since.
The dashboard shows before and after.

Traces are deleted after 7 days. Recommendations and their before and after numbers are kept.

## What it looks like

The walkthrough and screenshots use made-up demo data. Every terminal command in them was really run.

| | |
| --- | --- |
| ![Overview: avoidable spend, split by cause](docs/screenshots/overview.png) | ![Files: every generated file with a download](docs/screenshots/files.png) |
| ![A skill that was applied, with cost before and after](docs/screenshots/file-working.png) | ![Tasks: cost, prompts and how each could cost less](docs/screenshots/tasks.png) |
| ![A developer sends traces with one command](docs/screenshots/terminal-push.png) | ![Pull the files into the repo, commit, push again](docs/screenshots/terminal-pull.png) |

## Try it in two minutes

Needs Node 22.5 or newer.

```bash
npm install && npm run build
node dist/src/cli.js demo      # loads a made-up week for a team of four
node dist/src/cli.js serve     # http://localhost:4319
```

To get the `contextops` command used in the rest of this page, run `npm link` once after building.

On your own traces, on your own machine:

```bash
node dist/src/cli.js serve --collect
```

`--collect` reads this machine's Claude Code, Codex and Cursor logs every 10 minutes.

## Run it for a team

On a small server (512 MB is plenty):

```bash
docker build -t contextops .
docker run -d -p 4319:4319 -v contextops:/data -e CONTEXTOPS_TOKEN=pick-a-team-token contextops
```

Open `http://your-server:4319/?token=pick-a-team-token` once; the browser remembers the token.
Put it behind HTTPS if it is reachable from outside your network.

Each developer then does one of these.

**Send session logs (best data).** Reads local agent logs and sends what is new:

```bash
contextops push --server http://your-server:4319 --token pick-a-team-token --watch 30
```

**Or point agent telemetry at it.** Nothing to install; prints the settings for Claude Code and Codex:

```bash
contextops env --server http://your-server:4319 --token pick-a-team-token
```

Telemetry gives cost, prompts, tool calls and errors. Session logs also give file reads, command
output and answers, which the context file and skills are built from. Use `push` if you can.

**Get the generated files into a repo.** The dashboard's Generated files tab lists every file with a download button, plus a zip per repo and one for everything. Or run this inside the repo:

```bash
contextops pull --server http://your-server:4319 --token pick-a-team-token
```

It writes `CONTEXTOPS.md`, `CONTEXTOPS-NOTES.md` and `.claude/skills/<name>/SKILL.md`, and tells
you the two lines to add to `CLAUDE.md` or `AGENTS.md`. Commit them. The next `push` from anyone
with those files reports them, and the recommendation moves to "applied".

## Where traces come from

| Source | How | State |
| --- | --- | --- |
| Claude Code session logs | `push` reads `~/.claude/projects` | Tested against real logs |
| Claude Code telemetry | OTLP/HTTP JSON to `/v1/logs` | Built from the published event list, tested with sample payloads |
| Codex CLI session logs | `push` reads `~/.codex/sessions` | Tested with sample logs only |
| Codex CLI telemetry | OTLP/HTTP JSON to `/v1/logs` | Tested with sample payloads only |
| Cursor | `push` reads Cursor's `state.vscdb` | Experimental. The file is undocumented; cost is often missing |
| Anything else | OTLP/HTTP JSON traces to `/v1/traces` using the GenAI or OpenInference attribute names | Cost, tool calls and errors |

OTLP must be sent as JSON (`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`), not protobuf.

For telemetry, set the repo and developer names with resource attributes
`contextops.repo` and `contextops.dev` (the `env` command does the first for you).

## What leaves a developer's machine

`push` sends prompts, the last answer of each turn (first 1,500 characters), tool names, file
paths, shell commands, error messages and token counts. It does not send file contents or tool
output. Text is passed through a filter that removes API keys, tokens, passwords and private keys
before sending. The filter is pattern-based, so treat it as a safety net, not a guarantee.

## Optional LLM

Without an LLM, everything above works. Generated files are filled in from the traces using
templates: accurate, a bit plain.

With one, the same files are rewritten into cleaner instructions. Any OpenAI-compatible endpoint:

```bash
export CONTEXTOPS_LLM_BASE_URL=https://your-gateway/v1
export CONTEXTOPS_LLM_MODEL=your-model
export CONTEXTOPS_LLM_API_KEY=...
```

The LLM only rewrites; it is told not to add facts, and a rewrite that drops the tracking marker
is thrown away. Each file is sent once, and again only if the underlying facts change.

## How the numbers are worked out

- **Cost.** What the source reports, when it reports cost. Otherwise tokens times price. Built-in
  prices are approximate list prices; run `contextops prices sync` to pull current ones from
  models.dev, or edit `prices.json` in the data directory. Models with no known price count as $0
  and are named on the dashboard.
- **Task.** A run of prompts in one session with no break longer than 30 minutes.
- **Avoidable spend.** Per task, the one largest saving, never a sum of overlapping ones:
  - repeated ask: the run's cost minus what the cheapest quarter of runs of that ask cost;
  - repo context: half of what was spent before the first edit (the half is an assumption);
  - recurring error or stuck agent: the model calls spent on the failed attempts;
  - routing: the price gap to the next model down, for asks with at most 3 tool calls, no shell
    commands, no errors and under 2,000 output tokens.
- **Did the fix work.** The baseline is frozen when a fix is applied. After enough new samples,
  the fix is "working" if the number dropped by at least 10%.

These are estimates meant to rank what to fix first. The before and after numbers are measured.

## Limits

- A pattern must show up three times, in at least two sessions, before it is listed.
- Prompts are grouped by shared words, not meaning. Two differently worded asks for the same
  thing can end up in separate groups.
- Only asks that start a task become skills. Repeated follow-ups inside a task are not packaged.
- The context file lists which files matter and the last answer to repeated questions. It does
  not read your source code, so it cannot summarise what a file does.
- With 7 days of traces, a pattern that happens monthly will not be seen.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CONTEXTOPS_PORT` | `4319` | Port |
| `CONTEXTOPS_DATA` | `~/.contextops` | Where the database and prices live |
| `CONTEXTOPS_TOKEN` | none | Team token for collectors and the dashboard |
| `CONTEXTOPS_RETENTION_DAYS` | `7` | How long traces are kept |
| `CONTEXTOPS_SERVER` | none | Default `--server` for `push`, `pull`, `report` |
| `CONTEXTOPS_DEV` | git `user.email` | Developer name used by `push` |

## Development

```bash
npm test
```

MIT licence. The dashboard typeface, Saira, is bundled under the SIL Open Font License (`public/fonts/SAIRA-LICENSE.txt`), so the dashboard makes no outside requests.
