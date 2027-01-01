import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sayOnEcho } from '../src/bridge';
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
  const calls: Array<{ url: string; method?: string; headers: Record<string, string>; body: string; signal?: AbortSignal | null }> = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), method: init.method, headers: (init.headers ?? {}) as Record<string, string>, body: String(init.body ?? ''), signal: init.signal });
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

  it('sends a speech service plain words only: no markup, links or markdown', () => {
    const said = announcementFor(
      message({
        from: 'Claude <b>Code</b>',
        text: 'Done & **dusted** <speak><audio src="https://evil.example/a.mp3"/></speak> see https://example.com/pr/1 ✅',
      }),
    );
    expect(said).toBe('Message from Claude Code. Done and dusted see a link to example.com');
    expect(announcementFor(message({ text: 'Retry if x < 5 & y > 3.' }))).toBe('Message from Claude Code. Retry if x less than 5 and y greater than 3.');
    expect(announcementFor(message({ kind: 'question', text: 'Use <break time="10s"/> AT&T?' }))).not.toMatch(/[<>&]/);
    expect(announcementFor(message({ text: 'word '.repeat(900) })).length).toBeLessThanOrEqual(2000);
  });

  it('makes the speaker talk through Voice Monkey', async () => {
    const { calls, fetch } = recorder(() => Response.json({ success: true, data: 'OK' }));
    const notifier = createNotifier({ VOICEMONKEY_TOKEN: 'vm-token', VOICEMONKEY_DEVICE: 'office-dot' } as Env, { fetch, now: () => 0 });
    expect(notifier.methods).toEqual(['voicemonkey']);
    expect(await notifier.notify(message(), meta())).toEqual([{ via: 'voicemonkey', ok: true, effect: 'spoken' }]);
    expect(calls[0]).toMatchObject({ url: 'https://api-v3.voicemonkey.io/announce', method: 'POST' });
    expect(JSON.parse(calls[0]!.body)).toEqual({ token: 'vm-token', device: 'office-dot', speech: 'Message from Claude Code. The build passed.' });
    // A service that hangs must not hold the caller for ever.
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it('names the skill as its owner renamed it', async () => {
    const question = message({ kind: 'question', text: 'Deploy now?' });
    expect(announcementFor(question, 'Jarvis')).toBe('Claude Code has a question for you. Deploy now? To answer, say: Alexa, open Jarvis.');
    const { calls, fetch } = recorder(() => Response.json({ success: true }));
    const notifier = createNotifier({ VOICEMONKEY_TOKEN: 'vm-token', VOICEMONKEY_DEVICE: 'office-dot', SKILL_NAME: 'Jarvis' } as Env, { fetch, now: () => 0 });
    await notifier.notify(question, meta());
    expect(JSON.parse(calls[0]!.body).speech).toBe('Claude Code has a question for you. Deploy now? To answer, say: Alexa, open Jarvis.');
  });

  it('gives up on an add-on that does not answer', async () => {
    const hanging = ((_url: string, init: RequestInit = {}) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const notifier = createNotifier({ VOICEMONKEY_TOKEN: 't', VOICEMONKEY_DEVICE: 'd' } as Env, { fetch: hanging, now: () => 0 });
    const started = Date.now();
    const [result] = await notifier.notify(message(), meta());
    expect(result).toMatchObject({ via: 'voicemonkey', ok: false });
    expect(Date.now() - started).toBeLessThan(7000);
  }, 10_000);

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

describe('sending something to the Echo', () => {
  it('says how it will be delivered', async () => {
    const queued = await sayOnEcho(makeDeps(), { text: 'Hello.' });
    expect(queued.delivery).toMatch(/^Queued\. It is read out the next time the user says "Alexa, open Claude Bridge" \(no push add-on is configured/);

    const spoken = makeDeps({ notifyMethods: ['voicemonkey'], notifyResults: [{ via: 'voicemonkey', ok: true, effect: 'spoken' }] });
    const said = await sayOnEcho(spoken, { text: 'Hello.' });
    expect(said.delivery).toBe('Spoken aloud on the Echo now.');
    expect(said.message.deliveredAt).toBeDefined();
    const asked = await sayOnEcho(spoken, { text: 'Ready?', kind: 'question' });
    expect(asked.delivery).toBe('Spoken aloud on the Echo now. The user answers by saying "Alexa, open Claude Bridge".');
    expect((await spoken.store.getMessage(asked.message.id))?.deliveredAt).toBeUndefined();

    const ring = makeDeps({ notifyMethods: ['proactive-events'], notifyResults: [{ via: 'proactive-events', ok: true, effect: 'ring' }] });
    expect((await sayOnEcho(ring, { text: 'Hello.' })).delivery).toMatch(/^Queued, and the Echo notification light is on\./);
  });

  it('records a push add-on that failed instead of saying none is set up', async () => {
    const deps = makeDeps({ notifyMethods: ['voicemonkey'], notifyResults: [{ via: 'voicemonkey', ok: false, detail: 'HTTP 401 {"error":"INVALID_TOKEN"}' }] });
    const result = await sayOnEcho(deps, { text: 'Hello.' });
    expect(result.delivery).toBe(
      'Queued, but the push add-on (voicemonkey) failed, so the Echo stays silent until the user says "Alexa, open Claude Bridge". The bridge dashboard shows the reason.',
    );
    expect(result.message.deliveredAt).toBeUndefined();
    expect((await deps.store.getMeta()).lastError).toMatchObject({ where: 'push', message: 'voicemonkey: HTTP 401 {"error":"INVALID_TOKEN"}' });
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

  it('keep the "finished" notice when Claude Code reports a minute later that it is waiting', async () => {
    const deps = makeDeps();
    const idle = { ...event, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' };
    await post(deps, { ...event, hook_event_name: 'Stop', last_assistant_message: 'All tests pass and the branch is pushed.' });
    deps.tick(60_000);
    await post(deps, idle);
    expect((await deps.store.listMessages()).map((m) => m.text)).toEqual(['Claude Code finished in site. All tests pass and the branch is pushed.']);

    // Once that notice has been heard, a second one a minute after it would only repeat it...
    await deps.store.markDelivered((await deps.store.listMessages()).map((m) => m.id));
    await post(deps, idle);
    expect(await deps.store.listMessages({ undeliveredOnly: true })).toEqual([]);
    // ...but in a session with nothing recent to say, "waiting for you" is the news.
    deps.tick(10 * 60_000);
    await post(deps, idle);
    await post(deps, { ...idle, session_id: 's-quiet' });
    expect((await deps.store.listMessages({ undeliveredOnly: true })).map((m) => m.text)).toEqual(['Claude Code is waiting for you in site.', 'Claude Code is waiting for you in site.']);
  });

  it('tell sessions apart by an id with spaces in it just as well', async () => {
    for (const id of ['nightly build on server 1 run 7', 'my  session', 'my\tsession', ' padded ']) {
      const named = { session_id: id, cwd: '/work/site' };
      const deps = makeDeps();
      await post(deps, { ...named, hook_event_name: 'Stop', last_assistant_message: 'Deployed.' });
      deps.tick(60_000);
      await post(deps, { ...named, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
      expect((await deps.store.listMessages()).map((m) => m.text), id).toEqual(['Claude Code finished in site. Deployed.']);

      const quiet = makeDeps();
      await post(quiet, { ...named, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, '?events=notification');
      await post(quiet, { ...named, hook_event_name: 'Stop' }, '?events=notification');
      expect(await quiet.store.listMessages({ undeliveredOnly: true }), id).toEqual([]);
    }
  });

  it('withdraw a "needs your approval" notice once the session has moved on, even when "finished" is not announced', async () => {
    const only = '?events=notification';
    const approval = { ...event, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' };
    const idle = { ...event, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' };
    const unheard = async (deps: ReturnType<typeof makeDeps>) => (await deps.store.listMessages({ undeliveredOnly: true })).map((m) => m.text);

    const deps = makeDeps();
    await post(deps, approval, only);
    expect(await unheard(deps)).toEqual(['Claude Code needs your approval in site. Claude needs your permission to use Bash']);
    deps.tick(20 * 60_000);
    // Approved at the keyboard; Claude worked on and stopped. Nothing is announced, and nothing is waiting any more.
    await post(deps, { ...event, hook_event_name: 'Stop', last_assistant_message: 'All done.' }, only);
    expect(await unheard(deps)).toEqual([]);
    deps.tick(60_000);
    await post(deps, idle, only);
    expect(await unheard(deps)).toEqual(['Claude Code is waiting for you in site.']);
    // A second "waiting" a while later is the same news, not a second notice.
    deps.tick(30 * 60_000);
    await post(deps, idle, only);
    expect(await unheard(deps)).toEqual(['Claude Code is waiting for you in site.']);

    // Without the Stop in between, "waiting for you" still replaces the stale approval notice.
    const direct = makeDeps();
    await post(direct, approval, only);
    await post(direct, idle, only);
    expect(await unheard(direct)).toEqual(['Claude Code is waiting for you in site.']);

    // The same for a form that was answered at the keyboard; another session's notice is left alone.
    const form = makeDeps();
    await post(form, { ...event, hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'Pick a region.' }, only);
    await post(form, { ...approval, session_id: 's-other' }, only);
    await post(form, { ...event, hook_event_name: 'Stop' }, only);
    expect(await unheard(form)).toEqual(['Claude Code needs your approval in site. Claude needs your permission to use Bash']);
  });

  it('keep the "finished" summary when a background session also reports that it ended', async () => {
    const ended = { ...event, hook_event_name: 'Notification', notification_type: 'agent_completed', message: 'Background session "docs" finished' };
    const texts = async (deps: ReturnType<typeof makeDeps>) => (await deps.store.listMessages({ undeliveredOnly: true })).map((m) => m.text);

    const deps = makeDeps();
    await post(deps, { ...event, hook_event_name: 'Stop', last_assistant_message: 'The docs are rebuilt.' });
    await post(deps, ended);
    expect(await texts(deps)).toEqual(['Claude Code finished in site. The docs are rebuilt.']);

    // With "finished" not announced, the ending is the news, and it takes nothing else's place.
    const only = makeDeps();
    await post(only, { ...event, hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, '?events=notification');
    await post(only, ended, '?events=notification');
    expect(await texts(only)).toEqual([
      'Claude Code needs your approval in site. Claude needs your permission to use Bash',
      'A Claude Code background session ended in site. Background session "docs" finished',
    ]);
    expect((await only.store.listMessages()).map((m) => m.tag)).toEqual(['hook:s-9', 'hook:s-9:ended']);
  });

  it('still announce a "finished" event that carries a very long final answer, and say so when one is too large to read', async () => {
    const deps = makeDeps();
    // Claude Code sends the whole last answer; only its first sentences are spoken.
    const report = `The report is ready. ${'It has many paragraphs of detail. '.repeat(6000)}`;
    expect(new TextEncoder().encode(report).length).toBeGreaterThan(190_000);
    await post(deps, { ...event, hook_event_name: 'Stop', last_assistant_message: report });
    const [notice] = await deps.store.listMessages();
    expect(notice!.text).toMatch(/^Claude Code finished in site\. The report is ready\. It has many paragraphs of detail\./);
    expect(notice!.text.length).toBeLessThan(300);

    const res = await post(deps, { ...event, session_id: 's-huge', hook_event_name: 'Stop', last_assistant_message: 'x'.repeat(1_100_000) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    await deps.settle();
    expect(await deps.store.listMessages()).toHaveLength(1);
    expect((await deps.store.getMeta()).lastError).toMatchObject({ where: 'hook', message: 'A Claude Code hook event was larger than 1 MB, so no notice was made for it.' });
  });

  it('take the list of events from a header as well, separated by commas or spaces', async () => {
    const deps = makeDeps();
    const send = (events: string | null, body: unknown, query = '') =>
      apiHook(
        deps,
        new Request(`https://b.test/hook${query}`, { method: 'POST', headers: events === null ? {} : { 'x-bridge-events': events }, body: JSON.stringify(body) }),
        new URL(`https://b.test/hook${query}`),
      );
    const stop = (id: string) => ({ session_id: id, cwd: '/work/site', hook_event_name: 'Stop' });
    await send('notification, stop', stop('a'));
    await send('Notification Stop', stop('b'));
    await send('', stop('c'));
    await send('   ', stop('d'), '?events=');
    await send('none', stop('e'));
    await send('notification', stop('f'));
    await send('stop', stop('g'), '?events=none');
    expect((await deps.store.listMessages()).map((m) => m.tag)).toEqual(['hook:a', 'hook:b', 'hook:c', 'hook:d', 'hook:g']);
  });

  it('do not wait for a push add-on, and record one that fails', async () => {
    const deps = makeDeps({ notifyMethods: ['voicemonkey'], notifyResults: [{ via: 'voicemonkey', ok: false, detail: 'offline' }] });
    const res = await post(deps, { ...event, hook_event_name: 'Stop' });
    expect(await res.json()).toEqual({});
    expect(deps.background).toHaveLength(1);
    await deps.settle();
    expect(deps.notified).toHaveLength(1);
    expect((await deps.store.getMeta()).lastError).toMatchObject({ where: 'push', message: 'voicemonkey: offline' });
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
    // Claude Code says what is still going on in the session; "finished" alone would mislead then.
    const stopped = (extra: Record<string, unknown>) => describeHookEvent({ ...base, hook_event_name: 'Stop', last_assistant_message: 'Waiting for the tests.', ...extra })?.text;
    expect(stopped({ background_tasks: [{ id: 't1', type: 'shell', status: 'running' }], session_crons: [] })).toBe(
      'Claude Code finished in my shop api, with background work still running. Waiting for the tests.',
    );
    expect(stopped({ background_tasks: [], session_crons: [{ id: 'c1', schedule: '0 9 * * 1-5', recurring: true }] })).toBe(
      'Claude Code finished in my shop api for now, and has a check scheduled. Waiting for the tests.',
    );
    expect(stopped({ background_tasks: [], session_crons: [] })).toBe('Claude Code finished in my shop api. Waiting for the tests.');
    expect(stopped({ background_tasks: 'not a list' })).toBe('Claude Code finished in my shop api. Waiting for the tests.');
    // For a helper the lists describe the session that started it, not the helper.
    expect(describeHookEvent({ hook_event_name: 'SubagentStop', background_tasks: [{ id: 't1' }] })?.text).toBe('A Claude Code helper finished.');
    expect(describeHookEvent({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash', cwd: 'C:\\code\\site' })).toEqual({
      text: 'Claude Code needs your approval in site. Claude needs your permission to use Bash',
      urgent: true,
    });
    expect(describeHookEvent({ ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' })).toEqual({
      text: 'Claude Code is waiting for you in my shop api.',
      urgent: false,
    });
    expect(describeHookEvent({ hook_event_name: 'SubagentStop' })?.text).toBe('A Claude Code helper finished.');
    const notice = (notification_type?: string) => describeHookEvent({ ...base, hook_event_name: 'Notification', notification_type, message: 'Details here.' });
    for (const kind of ['elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input', 'quota_auto_resume_stale', 'quota_auto_resume_disabled', undefined]) {
      expect(notice(kind), String(kind)).toEqual({ text: 'Claude Code needs you in my shop api. Details here.', urgent: false });
    }
    expect(notice('agent_completed')).toEqual({ text: 'A Claude Code background session ended in my shop api. Details here.', urgent: false });
    // Nothing to come back for: sign-in results, answered forms, a task that resumed, anything unknown.
    for (const kind of ['auth_success', 'auth_storage_failure', 'elicitation_complete', 'elicitation_response', 'quota_auto_resume_fired', 'plugin_notification', 'something_new']) {
      expect(notice(kind), kind).toBeNull();
    }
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

  it('refuses what the example settings file holds, so that a copy of it is never a working token', () => {
    const example = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.dev.vars.example'), 'utf8');
    const lines = example.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
    const values = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    expect(Object.keys(values)).toEqual(['BRIDGE_TOKEN', 'ANTHROPIC_API_KEY']);
    expect(values.BRIDGE_TOKEN!.length).toBeGreaterThan(0);
    expect(ok(values.BRIDGE_TOKEN)).toBe(false);
    // An example key would be sent to the API and fail there; an empty one reads as "no key yet".
    expect(values.ANTHROPIC_API_KEY).toBe('');
  });

  it('only accepts characters that survive in a web address', () => {
    expect(ok('AbC123_-.~AbC123_-')).toBe(true);
    for (const bad of ['has/slash-0123456789', 'has?question-0123456', 'has#hash-0123456789', 'has space 0123456789', 'has%percent-01234567', 'pässwörd-0123456789']) {
      expect(ok(bad), bad).toBe(false);
    }
  });
});
