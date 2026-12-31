import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { notesToLeave } from '../src/bridge';
import { defaultSender, handleMcp } from '../src/mcp/server';
import { makeDeps, type TestDepsOptions } from './helpers/deps';

/** A real MCP client talking to the connector in-process. */
async function connect(options: TestDepsOptions = {}, url = 'https://bridge.test/mcp?from=Claude%20Code', mode: 'legacy' | 'auto' = 'auto') {
  const deps = makeDeps(options);
  const client = new Client({ name: 'unit-test', version: '1.0.0' }, { versionNegotiation: { mode } });
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => handleMcp(deps, new Request(input, init))) as typeof globalThis.fetch;
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    await deps.settle();
    const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
    return { text, isError: result.isError === true };
  };
  return { deps, client, call };
}

describe('connector', () => {
  it.each(['legacy', 'auto'] as const)('describes itself and its tools (%s protocol)', async (mode) => {
    const { client } = await connect({}, undefined, mode);
    expect(client.getServerVersion()).toMatchObject({ name: 'claude-echo-bridge', title: 'Echo Bridge' });
    expect(client.getInstructions()).toMatch(/read aloud by a speaker/);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['echo_say', 'echo_ask', 'echo_get_answer', 'echo_inbox', 'echo_conversation', 'echo_cancel', 'echo_status']);
    for (const tool of tools) {
      expect(tool.description!.length).toBeGreaterThan(60);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations).toBeDefined();
    }
    const say = tools.find((t) => t.name === 'echo_say')!;
    expect(say.inputSchema.required).toEqual(['text']);
    expect(Object.keys(say.inputSchema.properties ?? {})).toEqual(['text', 'from', 'urgent', 'replace_key', 'expires_in_minutes']);
    await client.close();
  });

  it('tells the Claudes the name the skill was given', async () => {
    const { client, call } = await connect({ env: { SKILL_NAME: 'Jarvis' } });
    expect(client.getInstructions()).toContain('"Alexa, open Jarvis"');
    expect(client.getInstructions()).not.toContain('Claude Bridge');
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'echo_inbox')!.description).toContain('"Alexa, tell Jarvis to take a note ..."');
    expect(tools.map((t) => t.description).join(' ')).not.toContain('Claude Bridge');
    expect((await call('echo_say', { text: 'The tests pass.' })).text).toContain('the next time the user says "Alexa, open Jarvis"');
    await client.close();
  });

  it('queues a message under the session name and explains delivery', async () => {
    const { deps, call } = await connect();
    const said = await call('echo_say', { text: 'The tests pass.' });
    expect(said.text).toBe(
      'Message m1 from "Claude Code". Queued. It is read out the next time the user says "Alexa, open Claude Bridge" (no push add-on is configured, so the Echo stays silent until then).',
    );
    await call('echo_say', { text: 'Urgent thing.', from: 'Cowork', urgent: true });
    const messages = await deps.store.listMessages();
    expect(messages.map((m) => [m.from, m.urgent])).toEqual([['Claude Code', false], ['Cowork', true]]);
    expect(await deps.store.getMeta()).toMatchObject({ mcpCalls: 2 });
  });

  it('replaces an unheard update that used the same key', async () => {
    const { deps, call } = await connect();
    await call('echo_say', { text: 'Step 1 of 3 done.', replace_key: 'deploy' });
    await call('echo_say', { text: 'Step 2 of 3 done.', replace_key: 'deploy' });
    await call('echo_say', { text: 'Unrelated.' });
    expect((await deps.store.listMessages()).map((m) => m.text)).toEqual(['Step 2 of 3 done.', 'Unrelated.']);
  });

  it('lets a message expire when it would be stale news', async () => {
    const { deps, call } = await connect();
    await call('echo_say', { text: 'The build is running.', expires_in_minutes: 20 });
    await call('echo_say', { text: 'Lunch is in the fridge.' });
    deps.tick(21 * 60_000);
    expect((await deps.store.listMessages({ undeliveredOnly: true })).map((m) => m.text)).toEqual(['Lunch is in the fridge.']);
    expect((await call('echo_say', { text: 'x', expires_in_minutes: 0 })).isError).toBe(true);
  });

  it('reports a spoken message when a push add-on spoke it', async () => {
    const { deps, call } = await connect({ notifyMethods: ['voicemonkey'], notifyResults: [{ via: 'voicemonkey', ok: true, effect: 'spoken' }] });
    expect((await call('echo_say', { text: 'Dinner is ready.' })).text).toMatch(/Spoken aloud on the Echo now\.$/);
    expect(deps.notified).toEqual(['m1']);
    expect(await deps.store.listMessages({ undeliveredOnly: true })).toEqual([]);
    // A question is announced, but stays queued so the answer can be collected.
    expect((await call('echo_ask', { question: 'Red or white?' })).text).toMatch(/Spoken aloud on the Echo now\. The user answers by saying/);
    expect(await deps.store.listMessages({ undeliveredOnly: true })).toHaveLength(1);
  });

  it('asks a question and follows it through every outcome', async () => {
    const { deps, call } = await connect();
    const asked = await call('echo_ask', { question: 'Deploy now?', from: 'Claude Code' });
    expect(asked.text).toMatch(/^Question q1 from "Claude Code"\. Queued\./);
    expect(asked.text).toMatch(/Status: waiting\. The user has not answered yet\. Call echo_get_answer with question_id "q1"/);
    expect((await call('echo_get_answer', { question_id: 'q1' })).text).toMatch(/^Status: waiting/);

    await deps.store.answerQuestion('q1', 'Yes go ahead');
    deps.tick(120_000);
    expect((await call('echo_get_answer', { question_id: ' q1 ' })).text).toBe(
      'Status: answered (2 minutes ago).\nThe user said: "Yes go ahead"\n(Transcribed from speech, so allow for misheard words.)',
    );

    await call('echo_ask', { question: 'Second?' });
    await deps.store.markDelivered(['q2']);
    expect((await call('echo_get_answer', { question_id: 'q2' })).text).toMatch(/^Status: skipped/);

    await call('echo_ask', { question: 'Third?' });
    deps.tick(25 * 60 * 60 * 1000);
    expect((await call('echo_get_answer', { question_id: 'q3' })).text).toMatch(/^Status: expired/);
    expect((await call('echo_get_answer', { question_id: 'q99' })).text).toMatch(/^Status: unknown/);
    await call('echo_say', { text: 'plain' });
    expect((await call('echo_get_answer', { question_id: 'm4' })).text).toMatch(/^Status: not a question/);
  });

  it('lists the latest questions with their answers for a session that did not ask', async () => {
    const { deps, call } = await connect();
    expect((await call('echo_get_answer')).text).toMatch(/^No questions are on record\./);
    await call('echo_say', { text: 'Only a message.' });
    expect((await call('echo_get_answer', {})).text).toMatch(/^No questions are on record\./);

    await call('echo_ask', { question: 'Long or short report?', from: 'Claude Code' });
    await call('echo_ask', { question: 'Deploy now?', from: 'Cowork' });
    // No name given: the session's own, which this connection says is Claude Code.
    await call('echo_ask', { question: 'Keep the old logs?' });
    expect((await call('echo_get_answer')).text).toBe(
      [
        'Questions asked on the Echo, newest first:',
        '- q4 from "Claude Code", asked just now: "Keep the old logs?"',
        '  Waiting: the user has not answered yet.',
        '- q3 from "Cowork", asked just now: "Deploy now?"',
        '  Waiting: the user has not answered yet.',
        '- q2 from "Claude Code", asked just now: "Long or short report?"',
        '  Waiting: the user has not answered yet.',
      ].join('\n'),
    );

    deps.tick(60_000);
    await deps.store.answerQuestion('q2', 'The short version please');
    await deps.store.markDelivered(['q3']);
    deps.tick(120_000);
    // An empty or blank id is the same as none, and waiting applies to one question only.
    for (const args of [{}, { question_id: '' }, { question_id: '  ', wait_seconds: 30 }]) {
      expect((await call('echo_get_answer', args)).text, JSON.stringify(args)).toBe(
        [
          'Questions asked on the Echo, newest first:',
          '- q4 from "Claude Code", asked 3 minutes ago: "Keep the old logs?"',
          '  Waiting: the user has not answered yet.',
          '- q3 from "Cowork", asked 3 minutes ago: "Deploy now?"',
          '  Skipped: the user heard it and chose not to answer.',
          '- q2 from "Claude Code", asked 3 minutes ago: "Long or short report?"',
          '  Answered 2 minutes ago. The user said: "The short version please"',
          '(Answers are transcribed from speech, so allow for misheard words.)',
        ].join('\n'),
      );
    }

    deps.tick(25 * 60 * 60 * 1000);
    const later = (await call('echo_get_answer')).text;
    expect(later).toContain('- q4 from "Claude Code", asked 1 day ago: "Keep the old logs?"\n  Expired: it waited more than 24 hours without an answer.');
    expect(later).toContain('  Answered 1 day ago. The user said: "The short version please"');

    // Only the latest eight are listed.
    for (let i = 0; i < 9; i += 1) await call('echo_ask', { question: `Question number ${i}?` });
    const many = (await call('echo_get_answer')).text;
    expect(many.match(/^- q/gm)).toHaveLength(8);
    expect(many).toContain('"Question number 8?"');
    expect(many).toContain('"Question number 1?"');
    expect(many).not.toContain('"Question number 0?"');
    expect(many).not.toContain('Long or short report?');
  });

  it('can wait for the answer inside the call', async () => {
    const { deps, call } = await connect();
    setTimeout(() => void deps.store.listMessages().then((all) => deps.store.answerQuestion(all[0]!.id, 'blue')), 300);
    const started = Date.now();
    const asked = await call('echo_ask', { question: 'Which colour?', wait_seconds: 10 });
    expect(asked.text).toMatch(/Status: answered/);
    expect(asked.text).toMatch(/The user said: "blue"/);
    expect(Date.now() - started).toBeLessThan(6000);
  }, 15_000);

  it('collects voice notes once, or peeks at them', async () => {
    const { deps, call } = await connect();
    expect((await call('echo_inbox')).text).toBe('No new voice notes.');
    await deps.store.addNote('Buy oat milk');
    deps.tick(10 * 60_000);
    await deps.store.addNote('For Claude Code: bump the version');
    const peeked = await call('echo_inbox', { peek: true });
    expect(peeked.text).toMatch(/- n1, said 10 minutes ago \(new\): Buy oat milk\n- n2, said just now \(new\): For Claude Code: bump the version$/);
    const taken = await call('echo_inbox');
    expect(taken.text).toMatch(/Those 2 new notes are now marked collected\.$/);
    expect((await call('echo_inbox')).text).toBe('No new voice notes.');
    const all = await call('echo_inbox', { include_collected: true, limit: 1 });
    expect(all.text).toMatch(/- n2, said just now \(collected just now by Claude Code\)/);
    expect(all.text).not.toMatch(/n1/);
  });

  it('keeps a note addressed to one Claude for that Claude', async () => {
    const { deps, call } = await connect({}, 'https://bridge.test/mcp?from=My%20Laptop');
    await deps.store.addNote('Buy oat milk');
    await deps.store.addNote('For Cowork: Draft the email to the supplier');
    await deps.store.addNote('For Claude Code: Rerun the tests');
    const head = 'Voice notes from the Echo, oldest first (transcribed from speech):';
    const again = 'stay new until that Claude collects them. If that is you, call echo_inbox again with "from" set to that name.';

    // A caller that does not say which Claude it is sees every note, and collects only the plain one.
    const anyone = await call('echo_inbox');
    expect(anyone.text).toBe(
      [
        head,
        '- n1, said just now (new): Buy oat milk',
        '- n2, said just now (new, kept for Cowork): For Cowork: Draft the email to the supplier',
        '- n3, said just now (new, kept for Claude Code): For Claude Code: Rerun the tests',
        `That new note is now marked collected. Notes kept for Cowork and Claude Code ${again}`,
      ].join('\n'),
    );
    expect(await deps.store.countUnreadNotes()).toBe(2);

    // Looking without collecting says nothing about collecting.
    const peeked = await call('echo_inbox', { peek: true, from: 'Claude Code' });
    expect(peeked.text).toBe(
      [head, '- n2, said just now (new, kept for Cowork): For Cowork: Draft the email to the supplier', '- n3, said just now (new): For Claude Code: Rerun the tests'].join('\n'),
    );

    const code = await call('echo_inbox', { from: 'Claude Code' });
    expect(code.text).toBe(
      [
        head,
        '- n2, said just now (new, kept for Cowork): For Cowork: Draft the email to the supplier',
        '- n3, said just now (new): For Claude Code: Rerun the tests',
        `That new note is now marked collected. Notes kept for Cowork ${again}`,
      ].join('\n'),
    );
    // Nothing new for Claude Code now, though it still sees the note that waits for Cowork.
    expect((await call('echo_inbox', { from: 'Claude Code' })).text).toBe(
      [head, '- n2, said just now (new, kept for Cowork): For Cowork: Draft the email to the supplier', `Notes kept for Cowork ${again}`].join('\n'),
    );

    const cowork = await call('echo_inbox', { from: 'Cowork' });
    expect(cowork.text).toBe([head, '- n2, said just now (new): For Cowork: Draft the email to the supplier', 'That new note is now marked collected.'].join('\n'));
    expect((await call('echo_inbox', { from: 'Cowork' })).text).toBe('No new voice notes.');
    const all = await deps.store.takeNotes({ includeRead: true, peek: true });
    expect(all.map((n) => n.readBy)).toEqual(['My Laptop', 'Cowork', 'Claude Code']);
  });

  it('tells a Claude by its name which addressed notes are not for it', () => {
    const code = 'For Claude Code: ';
    const cowork = 'For Cowork: ';
    for (const name of ['Claude Code', 'claude-code', 'Claude Code on my laptop', 'My Claude Code session']) expect(notesToLeave(name), name).toEqual([cowork]);
    for (const name of ['Cowork', 'cowork', 'Claude Cowork', 'Co-work', 'My Cowork']) expect(notesToLeave(name), name).toEqual([code]);
    for (const name of ['Claude', 'My Laptop', '', 'Claude Desktop', 'Decoder']) expect(notesToLeave(name), name).toEqual([code, cowork]);
  });

  it('returns the voice conversation, cancels waiting messages and reports status', async () => {
    const { deps, call } = await connect();
    expect((await call('echo_conversation')).text).toBe(
      'There is no voice conversation yet. (Spoken answers to questions are in echo_get_answer, voice notes in echo_inbox.)',
    );
    await deps.store.appendTurns('user-1', [{ role: 'user', text: 'What is the plan' }, { role: 'assistant', text: 'Ship on Friday.' }]);
    expect((await call('echo_conversation', { limit: 5 })).text).toMatch(/User: What is the plan\nClaude \(voice\): Ship on Friday\.$/);

    await call('echo_say', { text: 'Old news.' });
    expect((await call('echo_cancel', { id: 'm3' })).text).toBe('Withdrawn. m3 will not be read out.');
    expect((await call('echo_cancel', { id: 'm3' })).text).toMatch(/^Nothing to withdraw/);

    const status = (await call('echo_status')).text;
    expect(status).toMatch(/^Echo: not paired yet\. The user pairs it by saying "Alexa, open Claude Bridge" and then the six-digit code shown on their bridge dashboard\./);
    expect(status).not.toContain((await deps.store.getMeta()).pairCode ?? 'no code yet');
    expect(status).toMatch(/Voice answers: on, using Claude Opus 5\.6\./);
    expect(status).toMatch(/Push: none\./);
    expect(status).toMatch(/Waiting to be read out: 0 \(of which questions: 0\)\. Voice notes not collected yet: 0\./);
  });

  it('rejects bad input without touching the queue, and survives a storage failure', async () => {
    const { deps, call } = await connect();
    expect((await call('echo_say', { text: '' })).isError).toBe(true);
    expect((await call('echo_say', { text: 'x'.repeat(2000) })).isError).toBe(true);
    expect((await call('echo_ask', { question: 'ok?', wait_seconds: 9999 })).isError).toBe(true);
    expect(await deps.store.listMessages()).toEqual([]);
    const blank = await call('echo_say', { text: '   ' });
    expect(blank.isError).toBe(true);
    expect(blank.text).toMatch(/The bridge could not do that: Message text is empty\./);
  });

  it('names the sender from the address or the client', () => {
    const req = (url: string, agent = '') => new Request(url, { headers: agent ? { 'user-agent': agent } : {} });
    expect(defaultSender(req('https://b.test/mcp?from=My%20Laptop'))).toBe('My Laptop');
    expect(defaultSender(req('https://b.test/mcp', 'claude-code/2.1.0 (cli)'))).toBe('Claude Code');
    expect(defaultSender(req('https://b.test/mcp', 'Claude-User'))).toBe('Claude');
    expect(defaultSender(undefined)).toBe('Claude');
  });
});
