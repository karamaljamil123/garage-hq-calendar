import { modelLabel, resolveModel } from '../claude/models';
import type { Deps, Env, StatusSnapshot } from '../types';
import { ago, skillName } from '../util';

/** Shorter tokens are refused: the token is the only thing protecting the connector and the API. */
export const MIN_TOKEN_CHARS = 16;

/** The token is also part of web addresses (/mcp/<token>, /app/<token>), so only characters that survive there are accepted. */
const TOKEN_SHAPE = /^[A-Za-z0-9._~-]+$/;

export const TOKEN_RULE = `at least ${MIN_TOKEN_CHARS} characters, using only letters, digits, - and _`;

export function tokenConfigured(env: Env): boolean {
  const token = (env.BRIDGE_TOKEN ?? '').trim();
  return token.length >= MIN_TOKEN_CHARS && TOKEN_SHAPE.test(token);
}

/**
 * `pairingCode` adds the code a skill has to say while none is paired. Only the owner's dashboard
 * asks for it: the code is kept out of the JSON status and out of what the connector tells a Claude.
 */
export async function buildStatus(deps: Deps, options: { pairingCode?: boolean } = {}): Promise<StatusSnapshot> {
  const [meta, messages, notes, conversation] = await Promise.all([
    deps.store.getMeta(),
    deps.store.listMessages(),
    deps.store.takeNotes({ includeRead: true, peek: true, limit: 60 }),
    deps.store.latestConversation(),
  ]);
  const envSkill = deps.env.ALEXA_SKILL_ID?.trim();
  const skillId = envSkill || meta.skillId || undefined;
  const snapshot: StatusSnapshot = {
    now: deps.now(),
    skillName: skillName(deps.env),
    tokenConfigured: tokenConfigured(deps.env),
    claudeConfigured: deps.brain.available,
    model: resolveModel(deps.env),
    webSearch: deps.env.WEB_SEARCH?.trim().toLowerCase() === 'on',
    alexaVerification: deps.env.ALEXA_VERIFY !== 'off',
    pushMethods: deps.notifier.methods,
    alexaRequests: meta.alexaRequests,
    mcpCalls: meta.mcpCalls,
    waitingMessages: messages.filter((m) => m.deliveredAt === undefined).length,
    openQuestions: messages.filter((m) => m.kind === 'question' && m.deliveredAt === undefined).length,
    unreadNotes: notes.filter((n) => n.readAt === undefined).length,
    recentMessages: messages.slice(-15),
    recentNotes: notes.slice(-15),
    recentTurns: (conversation?.turns ?? []).slice(-12),
  };
  if (skillId) {
    snapshot.skillId = skillId;
    snapshot.skillIdSource = envSkill ? 'env' : 'paired';
  } else if (options.pairingCode) {
    snapshot.pairing = await deps.store.pairingCode();
  } else {
    const paused = meta.pairLockedUntil !== undefined && meta.pairLockedUntil > snapshot.now;
    snapshot.pairing = paused ? { lockedUntil: meta.pairLockedUntil! } : {};
  }
  if (meta.lastAlexaAt !== undefined) snapshot.lastAlexaAt = meta.lastAlexaAt;
  if (meta.lastAlexaRequest) snapshot.lastAlexaRequest = meta.lastAlexaRequest;
  if (meta.lastMcpAt !== undefined) snapshot.lastMcpAt = meta.lastMcpAt;
  if (meta.lastMcpClient) snapshot.lastMcpClient = meta.lastMcpClient;
  if (meta.locale) snapshot.locale = meta.locale;
  if (meta.lastError) snapshot.lastError = meta.lastError;
  return snapshot;
}

/** The status as a few plain sentences (for the connector's status tool). */
export function describeStatus(s: StatusSnapshot): string {
  const lines: string[] = [];
  lines.push(
    s.skillId
      ? s.lastAlexaAt !== undefined
        ? `Echo: connected. Last heard from the Echo ${ago(s.lastAlexaAt, s.now)}.`
        : 'Echo: a skill id is configured, but the Echo has not called the bridge yet.'
      : s.lastAlexaAt === undefined && !s.pairing?.lockedUntil
        ? `Echo: not paired yet. The user pairs it by saying "Alexa, open ${s.skillName}" and then the six-digit code shown on their bridge dashboard.`
        : `Echo: not paired. ${s.pairing?.lockedUntil ? 'Pairing is paused after too many wrong codes; the bridge dashboard explains how to resume.' : 'The bridge dashboard shows the six-digit code to say to the Echo.'}`,
  );
  lines.push(
    s.claudeConfigured
      ? `Voice answers: on, using ${modelLabel(s.model)}${s.webSearch ? ' with web search' : ''}.`
      : 'Voice answers: off (no Claude API key on the bridge). Messages, questions and voice notes still work.',
  );
  lines.push(
    s.pushMethods.length
      ? `Push: ${s.pushMethods.join(', ')}.`
      : `Push: none. Messages are read out when the user says "Alexa, open ${s.skillName}".`,
  );
  lines.push(
    `Waiting to be read out: ${s.waitingMessages} (of which questions: ${s.openQuestions}). Voice notes not collected yet: ${s.unreadNotes}.`,
  );
  if (s.lastError) lines.push(`Last problem (${ago(s.lastError.at, s.now)}, ${s.lastError.where}): ${s.lastError.message}`);
  return lines.join('\n');
}
