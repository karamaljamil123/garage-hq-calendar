import { describe, expect, it } from 'vitest';
import { apiHook, describeHookEvent } from '../src/web/api';
import { tokenConfigured } from '../src/web/status';
import { announcementFor, createNotifier } from '../src/notify';
import type { BridgeMeta, Env, OutboxMessage } from '../src/types';
import { makeDeps } from './helpers/deps';

const message = (extra: Partial<OutboxMessage> = {}): OutboxMessage => ({
  id: 'm1', from: 'Claude Code', text: 'The build passed.', kind: 'message', urgent: false, createdAt: 1, ...extra,
});
const meta = (extra: Partial<BridgeMeta> = {}): BridgeMeta => ({ seq: 1, alexaRequests: 0, mcpCalls: 0, ...extra });

function recorder(respond: (url: string) => Response) {
  const calls: Array<{ url: string; method?: string; headers: Record<string, string>; body: string }> = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method, headers: (init.headers ?? {}) as Record<string, string>, body: String(init.body ?? '') });
    return respond(String(url));
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

describe('push add-ons', () => {
  it('does nothing when none is configured', async () => {
    const notifier = createNotifier({} as Env, { fetch: globalThis.fetch, now: () => 0 });
    expect(notifier.methods).toEqual([]);
    expect(await notifier.notify(message(), meta())).toEqual([]);
  });

  it('words announcements for messages and questions', () => {
    expect(announcementFor(message())).toBe('Message from Claude Code. The build passed.');
    expect(announcementFor(message({ kind: 'question', text: 'Deploy now?' }))).toBe(
      'Claude Code has a question for you. Deploy now? To answer, say: Alexa, open Claude Bridge.',
    );
    expect(announcementFor(message({ kind: 'question', text: 'x'.repeat(400) }))).toBe(
      'Claude Code has a question for you. To answer, say: Alexa, open Claude Bridge.',
    );
  });

  it('makes the speaker talk through Voice Monkey', async () => {
    const { calls, fetch } = recorder(() => Response.json({ success: true, data: 'OK' }));
    const notifier = createNotifier({ VOICEMONKEY_TOKEN: 'vm-token', VOICEMONKEY_DEVICE: 'office-dot' } as Env, { fetch, now: () => 0 });
    expect(notifier.methods).toEqual(['voicemonkey']);
    expect(await notifier.notify(message(), meta())).toEqual([{ via: 'voicemonkey', ok: true, effect: 'spoken' }]);
    expect(calls[0]).toMatchObject({ url: 'https://api-v3.voicemonkey.io/announce', method: 'POST' });
    expect(JSON.parse(calls[0]!.body)).toEqual({ token: 'vm-token', device: 'office-dot', speech: 'Message from Claude Code. The build passed.' });
  });

  it('reports Voice Monkey failures without throwing', async () => {
    const env = { VOICEMONKEY_TOKEN: 't', VOICEMONKEY_DEVICE: 'd' } as Env;
    const refused = createNotifier(env, { fetch: recorder(() => Response.json({ error: 'INVALID_TOKEN' }, { status: 401 })).fetch, now: () => 0 });
    expect(await refused.notify(message(), meta())).toEqual([{ via: 'voicemonkey', ok: false, detail: 'HTTP 401 {"error":"INVALID_TOKEN"}' }]);
    const offline = createNotifier(env, { fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch, now: () => 0 });
    expect(await offline.notify(message(), meta())).toEqual([{ via: 'voicemonkey', ok: false, detail: 'offline' }]);
  });

  it('lights the notification ring through Alexa, reusing its sign-in', async () => {
    let now = Date.UTC(2026, 11, 31, 10);
    const { calls, fetch } = recorder((url) =>
      url.includes('/auth/o2/token') ? Response.json({ access_token: 'lwa-token', expires_in: 3600 }) : new Response(null, { status: 202 }),
    );
    const notifier = createNotifier({ ALEXA_CLIENT_ID: 'cid', ALEXA_CLIENT_SECRET: 'secret' } as Env, { fetch, now: () => now });
    expect(notifier.methods).toEqual(['proactive-events']);
    const owner = meta({ ownerUserId: 'amzn1.ask.account.OWNER', apiEndpoint: 'https://api.eu.amazonalexa.com', locale: 'en-GB' });
    expect(await notifier.notify(message(), owner)).toEqual([{ via: 'proactive-events', ok: true, effect: 'ring' }]);

    expect(calls[0]!.url).toBe('https://api.amazon.com/auth/o2/token');
    expect(calls[0]!.body).toBe('grant_type=client_credentials&client_id=cid&client_secret=secret&scope=alexa%3A%3Aproactive_events');
    expect(calls[1]!.url).toBe('https://api.eu.amazonalexa.com/v1/proactiveEvents/stages/development');
    expect(calls[1]!.headers.authorization).toBe('Bearer lwa-token');
    const event = JSON.parse(calls[1]!.body);
    expect(event).toMatchObject({
      timestamp: '2026-12-31T10:00:00.000Z',
      event: { name: 'AMAZON.MessageAlert.Activated', payload: { state: { status: 'UNREAD', freshness: 'NEW' }, messageGroup: { creator: { name: 'Claude Code' }, count: 1 } } },
      localizedAttributes: [{ locale: 'en-GB' }],
      relevantAudience: { type: 'Unicast', payload: { user: 'amzn1.ask.account.OWNER' } },
    });
    expect(Date.parse(event.expiryTime) - Date.parse(event.timestamp)).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    expect(event.referenceId).toMatch(/^[A-Za-z0-9~-]+$/);

    now += 60_000;
    await notifier.notify(message({ id: 'm2' }), owner);
    expect(calls.filter((c) => c.url.includes('/auth/o2/token'))).toHaveLength(1);
    now += 2 * 60 * 60 * 1000;
    await notifier.notify(message({ id: 'm3' }), owner);
    expect(calls.filter((c) => c.url.includes('/auth/o2/token'))).toHaveLength(2);
  });

  it('explains what is missing for Alexa notifications and never calls a spoofed host', async () => {
    const { calls, fetch } = recorder((url) => (url.includes('/auth/o2/token') ? Response.json({ access_token: 't' }) : new Response('nope', { status: 403 })));
    const notifier = createNotifier({ ALEXA_CLIENT_ID: 'cid', ALEXA_CLIENT_SECRET: 'secret' } as Env, { fetch, now: () => 0 });
    expect((await notifier.notify(message(), meta()))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/open the skill on the Echo once/) });
    expect(calls).toHaveLength(0);
    const spoofed = meta({ ownerUserId: 'u', apiEndpoint: 'https://api.amazonalexa.com.evil.example' });
    expect((await notifier.notify(message(), spoofed))[0]).toEqual({ via: 'proactive-events', ok: false, detail: 'HTTP 403 nope' });
    expect(calls[1]!.url).toBe('https://api.amazonalexa.com/v1/proactiveEvents/stages/development');
  });
});

describe('Claude Code hook notices', () => {
  const event = { session_id: 's-9', cwd: '/work/site' };
  const post = (deps: ReturnType<typeof makeDeps>, body: unknown, query = '') =>
    apiHook(deps, new Request(`https://b.test/hook${query}`, { method: 'POST', body: JSON.stringify(body) }), new URL(`https://b.test/hook${query}`));

  it('keep only the latest state of a session', async () => {
    const deps = makeDeps();
    await post(deps, { ...event, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
    expect((await deps.store.listMessages()).map((m) => [m.text, m.urgent])).toEqual([['Claude Code needs your approval in site. Claude needs your permission to use Bash', true]]);
    await post(deps, { ...event, hook_event_name: 'Stop', last_assistant_message: 'Deployed.' });
    expect((await deps.store.listMessages()).map((m) => [m.text, m.urgent])).toEqual([['Claude Code finished in site. Deployed.', false]]);
  });

  it('are dropped when nobody hears them in time', async () => {
    const deps = makeDeps();
    await post(deps, { ...event, hook_event_name: 'Stop' }, '?expires_in_minutes=30');
    await post(deps, { ...event, session_id: 's-10', hook_event_name: 'Stop' });
    deps.tick(31 * 60_000);
    expect(await deps.store.listMessages({ undeliveredOnly: true })).toHaveLength(1);
    deps.tick(12 * 60 * 60_000);
    expect(await deps.store.listMessages({ undeliveredOnly: true })).toEqual([]);
  });
});

describe('Claude Code hook events', () => {
  const base = { session_id: 's-1', cwd: '/Users/me/dev/my_shop-api' };

  it('become short spoken notices', () => {
    expect(describeHookEvent({ ...base, hook_event_name: 'Stop', last_assistant_message: 'All 42 tests pass now. I also tidied `utils.ts`.\n\nNext: review the diff.' })).toEqual({
      text: 'Claude Code finished in my shop api. All 42 tests pass now. I also tidied utils.ts. Next: review the diff.',
      urgent: false,
    });
    expect(describeHookEvent({ ...base, hook_event_name: 'Stop' })).toEqual({ text: 'Claude Code finished in my shop api.', urgent: false });
    expect(describeHookEvent({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash', cwd: 'C:\\code\\site' })).toEqual({
      text: 'Claude Code needs your approval in site. Claude needs your permission to use Bash',
      urgent: true,
    });
    expect(describeHookEvent({ ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' })).toEqual({
      text: 'Claude Code is waiting for you in my shop api.',
      urgent: false,
    });
    expect(describeHookEvent({ hook_event_name: 'SubagentStop' })?.text).toBe('A Claude Code helper finished.');
    expect(describeHookEvent({ hook_event_name: 'Notification', notification_type: 'auth_success' })).toBeNull();
    expect(describeHookEvent({ hook_event_name: 'PreToolUse' })).toBeNull();
    expect(describeHookEvent({})).toBeNull();
  });

  it('are queued once per session and event, and always answer with an empty object', async () => {
    const deps = makeDeps();
    const post = (body: unknown, query = '') =>
      apiHook(deps, new Request(`https://b.test/hook${query}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), new URL(`https://b.test/hook${query}`));
    for (const body of [
      { ...base, hook_event_name: 'Stop', last_assistant_message: 'Draft one.' },
      { ...base, hook_event_name: 'Stop', last_assistant_message: 'Draft two.' },
      { ...base, session_id: 's-2', hook_event_name: 'Stop', last_assistant_message: 'Other session.' },
      { ...base, hook_event_name: 'SubagentStop', last_assistant_message: 'Helper.' },
      { ...base, hook_event_name: 'PreToolUse' },
      'not json at all',
      [1, 2, 3],
    ]) {
      const res = await post(body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
    }
    expect((await deps.store.listMessages()).map((m) => [m.from, m.text])).toEqual([
      ['Claude Code', 'Claude Code finished in my shop api. Draft two.'],
      ['Claude Code', 'Claude Code finished in my shop api. Other session.'],
    ]);
    const notices = await deps.store.listMessages();
    expect(notices.map((m) => m.expiresAt! - m.createdAt)).toEqual([12 * 60 * 60_000, 12 * 60 * 60_000]);
    await post({ ...base, hook_event_name: 'SubagentStop' }, '?events=subagentstop&from=Laptop');
    await post({ ...base, hook_event_name: 'Stop' }, '?events=subagentstop');
    const all = await deps.store.listMessages();
    expect(all).toHaveLength(3);
    expect(all[2]).toMatchObject({ from: 'Laptop', text: 'A Claude Code helper finished in my shop api.' });
  });
});

describe('bridge token', () => {
  const ok = (token: string | undefined) => tokenConfigured({ BRIDGE_TOKEN: token } as Env);

  it('needs sixteen characters or more', () => {
    expect(ok(undefined)).toBe(false);
    expect(ok('short-token')).toBe(false);
    expect(ok('exactly-16-chars')).toBe(true);
    expect(ok('  a-token-pasted-with-spaces-around  \n')).toBe(true);
  });

  it('only accepts characters that survive in a web address', () => {
    expect(ok('AbC123_-.~AbC123_-')).toBe(true);
    for (const bad of ['has/slash-0123456789', 'has?question-0123456', 'has#hash-0123456789', 'has space 0123456789', 'has%percent-01234567', 'pässwörd-0123456789']) {
      expect(ok(bad), bad).toBe(false);
    }
  });
});
