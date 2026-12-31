import type { Deps, NewMessage, NotifyResult, OutboxMessage } from './types';

export interface SayResult {
  message: OutboxMessage;
  notifications: NotifyResult[];
  /** One plain sentence describing how the user will get it. */
  delivery: string;
}

/**
 * Queue something for the Echo and fire any configured push add-ons.
 * Used by the MCP tools, the REST API and the Claude Code hook endpoint.
 */
export async function sayOnEcho(deps: Deps, input: NewMessage): Promise<SayResult> {
  const message = await deps.store.addMessage(input);
  let notifications: NotifyResult[] = [];
  if (deps.notifier.methods.length) {
    const meta = await deps.store.getMeta();
    notifications = await deps.notifier.notify(message, meta);
  }
  const spoken = notifications.some((n) => n.ok && n.effect === 'spoken');
  const ring = notifications.some((n) => n.ok && n.effect === 'ring');
  // A plain message that was already spoken aloud does not need to be read again.
  // Questions stay queued so the answer can be collected by voice.
  if (spoken && message.kind === 'message') {
    await deps.store.markDelivered([message.id]);
    message.deliveredAt = deps.now();
  }
  const delivery = spoken
    ? message.kind === 'question'
      ? 'Spoken aloud on the Echo now. The user answers by saying "Alexa, open Claude Bridge".'
      : 'Spoken aloud on the Echo now.'
    : ring
      ? 'Queued, and the Echo notification light is on. It is read out when the user says "Alexa, open Claude Bridge".'
      : 'Queued. It is read out the next time the user says "Alexa, open Claude Bridge" (no push add-on is configured, so the Echo stays silent until then).';
  return { message, notifications, delivery };
}
