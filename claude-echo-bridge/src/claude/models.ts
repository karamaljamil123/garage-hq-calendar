import type { Env } from '../types';

/** Used for voice answers unless CLAUDE_MODEL or a spoken "use ..." command says otherwise. */
export const DEFAULT_MODEL = 'claude-opus-5-6';

interface ModelInfo {
  label: string;
  /** Accepts output_config.effort. */
  effort: boolean;
  /** Supports server-side fallback when a request is declined. */
  fallback: boolean;
}

/** What the bridge knows about each model. Unknown ids still work; they just get a plain request. */
const MODELS: Record<string, ModelInfo> = {
  'claude-fable-5-2': { label: 'Claude Fable 5.2', effort: true, fallback: true },
  'claude-fable-5-1': { label: 'Claude Fable 5.1', effort: true, fallback: true },
  'claude-opus-5-6': { label: 'Claude Opus 5.6', effort: true, fallback: true },
  'claude-opus-5-5': { label: 'Claude Opus 5.5', effort: true, fallback: true },
  'claude-opus-5': { label: 'Claude Opus 5', effort: true, fallback: true },
  'claude-sonnet-5-6': { label: 'Claude Sonnet 5.6', effort: true, fallback: true },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', effort: true, fallback: true },
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5', effort: true, fallback: false },
};

/** Spoken choices ("use haiku") to model ids. */
export const MODEL_ALIASES: Record<string, string> = {
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

export function modelInfo(id: string): ModelInfo | undefined {
  return MODELS[id];
}

export function modelLabel(id: string): string {
  return MODELS[id]?.label ?? id;
}

/** The model for this turn: the user's spoken choice, else the configured default. */
export function resolveModel(env: Env, spokenChoice?: string): string {
  const configured = (env.CLAUDE_MODEL ?? '').trim();
  return spokenChoice || MODEL_ALIASES[configured.toLowerCase()] || configured || DEFAULT_MODEL;
}

export type Effort = 'low' | 'medium' | 'high';

/** Voice replies have to start within seconds, so effort defaults to low. */
export function resolveEffort(env: Env): Effort {
  const value = (env.CLAUDE_EFFORT ?? '').trim().toLowerCase();
  return value === 'medium' || value === 'high' ? value : 'low';
}
