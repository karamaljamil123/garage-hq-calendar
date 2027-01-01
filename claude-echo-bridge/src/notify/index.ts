import { toSpeakable } from '../alexa/speech';
import type { BridgeMeta, Env, Notifier, NotifyResult, OutboxMessage } from '../types';
import { errorMessage, skillName } from '../util';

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

/** An add-on that does not answer in this time is treated as failed; the message stays queued. */
const PUSH_TIMEOUT_MS = 5000;
const MAX_ANNOUNCEMENT_CHARS = 2000;

/**
 * Text as a speaker should say it, with nothing a speech service could take for markup: tags are
 * dropped, and the characters that markup is made of are spelled out.
 */
function forSpeaker(text: string): string {
  return toSpeakable(String(text ?? '').replace(/<\/?[a-z][^<>]*>/gi, ' '))
    .replace(/&/g, ' and ')
    .replace(/</g, ' less than ')
    .replace(/>/g, ' greater than ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** What a speaker announcement says for a message or question. `skill` is the name that opens the skill. */
export function announcementFor(message: OutboxMessage, skill = 'Claude Bridge'): string {
  const from = forSpeaker(message.from) || 'Claude';
  const text = forSpeaker(message.text);
  const hint = `To answer, say: Alexa, open ${skill}.`;
  const said =
    message.kind === 'question'
      ? text.length <= 240
        ? `${from} has a question for you. ${text} ${hint}`
        : `${from} has a question for you. ${hint}`
      : `Message from ${from}. ${text}`;
  return said.slice(0, MAX_ANNOUNCEMENT_CHARS);
}

/**
 * Voice Monkey (voicemonkey.io) is a third-party service with its own Alexa skill that can make a
 * speaker talk on demand. Announcement API v3: POST https://api-v3.voicemonkey.io/announce.
 */
function voiceMonkey(token: string, device: string, skill: string, deps: NotifyDeps): Adapter {
  return {
    name: 'voicemonkey',
    async send(message) {
      try {
        const res = await deps.fetch('https://api-v3.voicemonkey.io/announce', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, device, speech: announcementFor(message, skill) }),
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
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
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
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
                messageGroup: { creator: { name: forSpeaker(message.from) || 'Claude' }, count: 1 },
              },
            },
            localizedAttributes: [{ locale: meta.locale || 'en-US' }],
            relevantAudience: { type: 'Unicast', payload: { user: meta.ownerUserId } },
          }),
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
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
  if (vmToken && vmDevice) adapters.push(voiceMonkey(vmToken, vmDevice, skillName(env), deps));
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
