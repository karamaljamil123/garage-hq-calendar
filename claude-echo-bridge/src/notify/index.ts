import type { BridgeMeta, Env, Notifier, NotifyResult, OutboxMessage } from '../types';
import { errorMessage } from '../util';

/**
 * Optional ways to get the Echo's attention without the user opening the skill first.
 * With none configured, messages simply wait until the user says "Alexa, open Claude Bridge".
 */

interface NotifyDeps {
  fetch: typeof fetch;
  now: () => number;
}

interface Adapter {
  name: string;
  send(message: OutboxMessage, meta: BridgeMeta): Promise<NotifyResult>;
}

const OPEN_HINT = 'To answer, say: Alexa, open Claude Bridge.';

/** What a speaker announcement says for a message or question. */
export function announcementFor(message: OutboxMessage): string {
  const from = message.from || 'Claude';
  if (message.kind === 'question') {
    return message.text.length <= 240
      ? `${from} has a question for you. ${message.text} ${OPEN_HINT}`
      : `${from} has a question for you. ${OPEN_HINT}`;
  }
  return `Message from ${from}. ${message.text}`;
}

/**
 * Voice Monkey (voicemonkey.io) is a third-party service with its own Alexa skill that can make a
 * speaker talk on demand. Announcement API v3: POST https://api-v3.voicemonkey.io/announce.
 */
function voiceMonkey(token: string, device: string, deps: NotifyDeps): Adapter {
  return {
    name: 'voicemonkey',
    async send(message) {
      try {
        const res = await deps.fetch('https://api-v3.voicemonkey.io/announce', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, device, speech: announcementFor(message).slice(0, 2000) }),
        });
        if (res.ok) return { via: 'voicemonkey', ok: true, effect: 'spoken' };
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        return { via: 'voicemonkey', ok: false, detail: `HTTP ${res.status} ${detail}`.trim() };
      } catch (err) {
        return { via: 'voicemonkey', ok: false, detail: errorMessage(err) };
      }
    },
  };
}

const ALEXA_API_HOST = /^api(\.[a-z]+)?\.amazonalexa\.com$/;

/**
 * Alexa Proactive Events: Amazon's own notification channel. It lights the Echo's ring and plays
 * a chime; the user hears "you have 1 new message from ..." when they ask for notifications.
 * It cannot speak arbitrary text. Needs the skill's messaging client id and secret, the
 * events section in the skill manifest, and notifications switched on for the skill in the Alexa app.
 */
function proactiveEvents(clientId: string, clientSecret: string, deps: NotifyDeps): Adapter {
  let cached: { token: string; expiresAt: number } | undefined;

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > deps.now()) return cached.token;
    const res = await deps.fetch('https://api.amazon.com/auth/o2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
        scope: 'alexa::proactive_events',
      }).toString(),
    });
    if (!res.ok) throw new Error(`Amazon sign-in for notifications failed with HTTP ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('Amazon sign-in for notifications returned no access token');
    cached = { token: body.access_token, expiresAt: deps.now() + (body.expires_in ?? 3600) * 1000 };
    return cached.token;
  }

  return {
    name: 'proactive-events',
    async send(message, meta) {
      try {
        if (!meta.ownerUserId) {
          return { via: 'proactive-events', ok: false, detail: 'No Alexa user yet: open the skill on the Echo once first.' };
        }
        let host = 'api.amazonalexa.com';
        try {
          const seen = meta.apiEndpoint ? new URL(meta.apiEndpoint).hostname : '';
          if (ALEXA_API_HOST.test(seen)) host = seen;
        } catch {
          // keep the default region
        }
        const now = deps.now();
        const res = await deps.fetch(`https://${host}/v1/proactiveEvents/stages/development`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            timestamp: new Date(now).toISOString(),
            referenceId: `claude-bridge-${message.id}-${now}`,
            expiryTime: new Date(now + 23 * 60 * 60 * 1000).toISOString(),
            event: {
              name: 'AMAZON.MessageAlert.Activated',
              payload: {
                state: { status: 'UNREAD', freshness: 'NEW' },
                messageGroup: { creator: { name: message.from || 'Claude' }, count: 1 },
              },
            },
            localizedAttributes: [{ locale: meta.locale || 'en-US' }],
            relevantAudience: { type: 'Unicast', payload: { user: meta.ownerUserId } },
          }),
        });
        if (res.status === 202 || res.ok) return { via: 'proactive-events', ok: true, effect: 'ring' };
        if (res.status === 401 || res.status === 403) cached = undefined;
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        return { via: 'proactive-events', ok: false, detail: `HTTP ${res.status} ${detail}`.trim() };
      } catch (err) {
        return { via: 'proactive-events', ok: false, detail: errorMessage(err) };
      }
    },
  };
}

export function createNotifier(env: Env, deps: NotifyDeps): Notifier {
  const adapters: Adapter[] = [];
  const vmToken = env.VOICEMONKEY_TOKEN?.trim();
  const vmDevice = env.VOICEMONKEY_DEVICE?.trim();
  if (vmToken && vmDevice) adapters.push(voiceMonkey(vmToken, vmDevice, deps));
  const clientId = env.ALEXA_CLIENT_ID?.trim();
  const clientSecret = env.ALEXA_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) adapters.push(proactiveEvents(clientId, clientSecret, deps));

  return {
    methods: adapters.map((a) => a.name),
    async notify(message, meta) {
      return Promise.all(adapters.map((a) => a.send(message, meta)));
    },
  };
}
