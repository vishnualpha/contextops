import type { State } from './state.js';
import { clip, usd } from './util.js';

const STATUS: Record<string, string> = {
  open: 'Open', applied: 'Applied, waiting for data', verified: 'Applied, cost came down', not_reduced: 'Applied, no reduction yet', dismissed: 'Dismissed',
};
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const fmt = (name: string, v: number): string => (name.startsWith('%') || name.includes('per 100') ? v.toFixed(1) : usd(v));

/** The team report as Markdown, for the terminal, a PR comment or a chat message. */
export function markdownReport(s: State, limit = 25): string {
  const t = s.totals;
  const lines = [
    `# ContextOps team report`,
    '',
    `Last ${s.retentionDays} days · ${t.devs} developers · ${t.repos} repos · ${t.tasks} tasks`,
    '',
    `- Agent spend: **${usd(t.cost)}**`,
    `- Prompts per task: **${t.promptsPerTask.toFixed(1)}**`,
    `- Could have been saved: **${usd(t.saving)}**${t.cost ? ` (${Math.round((t.saving / t.cost) * 100)}%)` : ''}`,
    ...(s.unpriced.length ? [`- No price known for: ${s.unpriced.join(', ')} (counted as $0)`] : []),
    '',
    '## By developer',
    '',
    '| Developer | Tasks | Prompts per task | Cost | Cost per task | Could have saved |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...s.devs.map((d) => `| ${cell(d.dev)} | ${d.tasks} | ${d.promptsPerTask.toFixed(1)} | ${usd(d.cost)} | ${usd(d.costPerTask)} | ${usd(d.saving)} |`),
    '',
    '## Recommendations',
    '',
    ...(s.recs.filter((r) => r.status !== 'dismissed').length ? [] : ['Nothing yet. Recommendations appear once the same pattern shows up at least three times.', '']),
    ...s.recs.filter((r) => r.status !== 'dismissed').flatMap((r) => [
      `### ${r.title}`,
      `${r.kind} · ${r.repo === '*' ? 'all repos' : r.repo} · could have saved ${usd(r.saving)} · ${STATUS[r.status] ?? r.status}`,
      '',
      r.summary,
      ...(r.appliedAt && r.after !== null && r.afterN
        ? ['', r.basis === 'control' && r.control != null
          ? `Same period, ${r.metricName}: ${fmt(r.metricName, r.after)} for asks that called the skill, ${fmt(r.metricName, r.control)} for asks that did not. Before it was applied: ${fmt(r.metricName, r.baseline)}.`
          : `Since it was applied: ${r.metricName} went from ${fmt(r.metricName, r.baseline)} to ${fmt(r.metricName, r.after)}. No comparison group yet, so this is before and after only.`]
        : []),
      ...(r.usage?.unused ? ['', `**Downloaded but not called.** ${r.usage.asks} asks this skill is meant for came in after it was downloaded, and none of them called it.`] : []),
      '',
    ]),
    '## Most expensive tasks',
    '',
    '| Developer | Repo | Task | Prompts | Cost | How it could cost less | Saving |',
    '| --- | --- | --- | ---: | ---: | --- | ---: |',
    ...s.tasks.slice(0, limit).map((k) => `| ${cell(k.dev)} | ${cell(k.repo)} | ${cell(clip(k.title, 60))} | ${k.prompts} | ${usd(k.cost)} | ${cell(k.hint || '-')} | ${k.saving ? usd(k.saving) : '-'} |`),
    '',
    ...(s.alpha.length ? ['## Where ContextOps stops', '', ...s.alpha.map((x) => `- ${x.limit} ${x.alpha}`), '', 'Alpha is the agent operating layer from the team behind ContextOps: https://thealpha.ai', ''] : []),
  ];
  return lines.join('\n');
}
