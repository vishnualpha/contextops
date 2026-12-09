/** One normalized thing that happened in a coding-agent session. Every source is mapped to this. */
export type Kind = 'prompt' | 'llm' | 'tool' | 'answer';

export interface Ev {
  /** Stable id, used to drop duplicates when the same log is sent twice. */
  uid: string;
  ts: number;
  dev: string;
  /** claude-code | codex | cursor | otel */
  source: string;
  session: string;
  repo: string;
  kind: Kind;
  model?: string;
  /** Fresh (uncached) input tokens. */
  inTok?: number;
  outTok?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Cost in USD when the source reports it; otherwise priced from the token counts. */
  cost?: number | null;
  tool?: string;
  /** File path, shell command, search pattern... whatever the tool acted on. */
  target?: string;
  ok?: boolean;
  /** Prompt text, final answer text, or the error message of a failed tool call. */
  text?: string;
  /** Size of a tool result in characters, when known. */
  size?: number;
}

/** A file ContextOps generated that a collector found inside a developer's repo. */
export interface SeenArtifact {
  repo: string;
  recId: string;
  path: string;
}

export interface IngestBody {
  dev?: string;
  events: Ev[];
  artifacts?: SeenArtifact[];
}

export type RecKind = 'skill' | 'context' | 'issue' | 'loop' | 'routing';
export type RecStatus = 'open' | 'applied' | 'verified' | 'not_reduced' | 'dismissed' | 'gone';

export interface Rec {
  id: string;
  kind: RecKind;
  /** Repo name, or '*' for something that applies across repos. */
  repo: string;
  key: string;
  title: string;
  summary: string;
  /** Estimated USD that could have been saved inside the trace window. */
  saving: number;
  metricName: string;
  baseline: number;
  baselineN: number;
  status: RecStatus;
  created: number;
  lastSeen: number;
  appliedAt: number | null;
  appliedBy: string | null;
  /** The measure for work done with the fix in place. */
  after: number | null;
  afterN: number | null;
  /** The same measure, same period, for work done without the fix (developers who do not have the file). */
  control?: number | null;
  controlN?: number | null;
  /** What the verdict rests on: a same-period comparison group, or only before and after. */
  basis?: 'control' | 'before' | null;
  evidence: string[];
  data: Record<string, unknown>;
  /** Generated file content (template version). */
  artifact: string;
  /** LLM-polished version of the same file, when an LLM is configured. */
  artifactLlm: string | null;
  llmSrcHash: string | null;
  /** Where the file belongs inside a repo. */
  artifactPath: string;
  /** When this file was first downloaded from ContextOps (dashboard, zip or `contextops pull`). */
  downloadedAt?: number | null;
  /** Skills only: what the traces say happened after the download. */
  usage?: SkillUsage | null;
}

/** Whether a downloaded skill is being called, judged from traces alone. */
export interface SkillUsage {
  /** Asks this skill is meant for that arrived after the download, from agents whose traces show skill calls. */
  asks: number;
  /** How many of those asks called the skill. */
  calls: number;
  /** Enough matching asks came in and none of them called the skill. */
  unused: boolean;
}
