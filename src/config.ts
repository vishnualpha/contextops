import os from 'node:os';
import path from 'node:path';

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface Config {
  port: number;
  dataDir: string;
  /** Shared team token. Empty means no auth (fine on a laptop, not on a server). */
  token: string;
  retentionDays: number;
  /** Optional. ContextOps works without one; with one, generated files read better. */
  llm: LlmConfig | null;
}

export function defaultDataDir(): string {
  return process.env.CONTEXTOPS_DATA || path.join(os.homedir(), '.contextops');
}

export function loadConfig(over: Partial<Config> = {}): Config {
  const e = process.env;
  const llm =
    e.CONTEXTOPS_LLM_BASE_URL && e.CONTEXTOPS_LLM_MODEL
      ? {
          baseUrl: e.CONTEXTOPS_LLM_BASE_URL.replace(/\/+$/, ''),
          apiKey: e.CONTEXTOPS_LLM_API_KEY || '',
          model: e.CONTEXTOPS_LLM_MODEL,
        }
      : null;
  return {
    port: Number(e.CONTEXTOPS_PORT || 4319),
    dataDir: defaultDataDir(),
    token: e.CONTEXTOPS_TOKEN || '',
    retentionDays: Math.max(1, Number(e.CONTEXTOPS_RETENTION_DAYS || 7)),
    llm,
    ...Object.fromEntries(Object.entries(over).filter(([, v]) => v !== undefined)),
  } as Config;
}
