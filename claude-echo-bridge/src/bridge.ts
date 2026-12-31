import { NOTE_LABELS } from './alexa/commands';
import type { Deps, NewMessage, NotifyResult, OutboxMessage } from './types';
import { skillName } from './util';

export interface SayResult {
  message: OutboxMessage;
  notifications: NotifyResult[];
  /** One plain sentence describing how the user will get it. */
  delivery: string;
}

const open = (deps: Deps) => `the user says "Alexa, open ${skillName(deps.env)}"`;

/** Fires the configured push add-ons for a queued message and records the ones that fail. */
async function push(deps: Deps, message: OutboxMessage): Promise<NotifyResult[]> {
  if (!deps.notifier.methods.length) return [];
  const meta = await deps.store.getMeta();
  const notifications = await deps.notifier.notify(message, meta);
  const failed = notifications.filter((n) => !n.ok);
  if (failed.length) {
    await deps.store.recordError('push', failed.map((n) => `${n.via}: ${n.detail || 'failed'}`).join('; '));
  }
  // A plain message that was already spoken aloud does not need to be read again.
  // Questions stay queued so the answer can be collected by voice.
  if (message.kind === 'message' && notifications.some((n) => n.ok && n.effect === 'spoken')) {
    await deps.store.markDelivered([message.id]);
    message.deliveredAt = deps.now();
  }
  return notifications;
}

function describeDelivery(deps: Deps, message: OutboxMessage, notifications: NotifyResult[]): string {
  if (notifications.some((n) => n.ok && n.effect === 'spoken')) {
    return message.kind === 'question'
      ? `Spoken aloud on the Echo now. The user answers by saying "Alexa, open ${skillName(deps.env)}".`
      : 'Spoken aloud on the Echo now.';
  }
  if (notifications.some((n) => n.ok && n.effect === 'ring')) {
    return `Queued, and the Echo notification light is on. It is read out when ${open(deps)}.`;
  }
  if (!deps.notifier.methods.length) {
    return `Queued. It is read out the next time ${open(deps)} (no push add-on is configured, so the Echo stays silent until then).`;
  }
  const failed = notifications.filter((n) => !n.ok).map((n) => n.via);
  return `Queued, but the push add-on (${failed.join(', ') || deps.notifier.methods.join(', ')}) failed, so the Echo stays silent until ${open(deps)}. The bridge dashboard shows the reason.`;
}

/**
 * Queue something for the Echo and fire any configured push add-ons.
 * Used by the MCP tools, the REST API and the Claude Code hook endpoint.
 * With `pushInBackground` the call returns as soon as the message is queued.
 */
export async function sayOnEcho(deps: Deps, input: NewMessage, options: { pushInBackground?: boolean } = {}): Promise<SayResult> {
  const message = await deps.store.addMessage(input);
  if (options.pushInBackground) {
    if (deps.notifier.methods.length) deps.waitUntil(push(deps, message));
    return { message, notifications: [], delivery: 'Queued.' };
  }
  const notifications = await push(deps, message);
  return { message, notifications, delivery: describeDelivery(deps, message, notifications) };
}

/**
 * The labels of notes this caller leaves uncollected, because they are addressed to another Claude.
 * A caller that does not say which Claude it is leaves every addressed note.
 */
export function notesToLeave(caller: string): string[] {
  const mine = /^\s*(?:claude[-_ ]?)?co[-_ ]?work/i.test(caller)
    ? NOTE_LABELS.cowork
    : /\bclaude[-_ ]?code\b/i.test(caller)
      ? NOTE_LABELS.code
      : /\bco[-_ ]?work/i.test(caller)
        ? NOTE_LABELS.cowork
        : null;
  return Object.values(NOTE_LABELS).filter((label) => label !== mine);
}
