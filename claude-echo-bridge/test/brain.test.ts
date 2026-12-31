import { describe, expect, it } from 'vitest';
import { buildSystemPrompt, createBrain } from '../src/claude/brain';
import type { Env, VoiceReplyRequest } from '../src/types';
import { errorResponse, mockAnthropicFetch, sseResponse } from './helpers/anthropic-mock.mjs';

const env = (extra: Partial<Env> = {}) => ({ ANTHROPIC_API_KEY: 'sk-ant-test', ...extra }) as Env;
const request = (extra: Partial<VoiceReplyRequest> = {}): VoiceReplyRequest => ({
  history: [],
  text: 'What is the capital of France?',
  model: 'claude-opus-5-6',
  deadlineMs: 2000,
  ...extra,
});

describe('voice brain', () => {
  it('is unavailable without an API key', async () => {
    const brain = createBrain({} as Env);
    expect(brain.available).toBe(false);
    const reply = await brain.reply(request());
    expect((await reply.rest).error?.detail).toMatch(/ANTHROPIC_API_KEY/);
  });

  it('returns the whole answer when it finishes before the deadline', async () => {
    const fetch = mockAnthropicFetch(() => ['Paris. ', 'It sits on the Seine.']);
    const brain = createBrain(env(), { fetch });
    const reply = await brain.reply(
      request({ history: [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hello.' }, { role: 'assistant', text: '  ' }] }),
    );
    expect(reply.complete).toBe(true);
    expect(reply.spoken).toBe('Paris. It sits on the Seine.');
    expect((await reply.rest).fullText).toBe('Paris. It sits on the Seine.');

    const call = fetch.calls[0]!;
    expect(call.url).toContain('/v1/messages');
    expect(call.url).toMatch(/^https:\/\/api\.anthropic\.com\//);
    expect(`${call.headers.authorization ?? ''} ${call.headers['x-api-key'] ?? ''}`).toContain('sk-ant-test');
    expect(call.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(call.body.model).toBe('claude-opus-5-6');
    expect(call.body.stream).toBe(true);
    // Thinking counts toward the limit, so it has to leave room for more than the spoken words.
    expect(call.body.max_tokens).toBeGreaterThanOrEqual(4000);
    expect(call.body.fallbacks).toBe('default');
    expect(call.body.output_config).toEqual({ effort: 'low' });
    expect(call.body.thinking).toBeUndefined();
    expect(call.body.temperature).toBeUndefined();
    expect(call.body.tools).toBeUndefined();
    expect(call.body.system).toContain('Amazon Echo');
    // Blank history turns are dropped; the new question comes last.
    expect(call.body.messages).toEqual([
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello.' },
      { role: 'user', content: 'What is the capital of France?' },
    ]);
  });

  it('hands back finished sentences at the deadline and keeps generating', async () => {
    const fetch = mockAnthropicFetch(() =>
      sseResponse(['The answer has three parts. ', 'First, heat matters. ', 'Second', { text: ', pressure matters too. ', delayMs: 400 }, 'Third, time.']),
    );
    const brain = createBrain(env(), { fetch });
    const reply = await brain.reply(request({ deadlineMs: 150 }));
    expect(reply.complete).toBe(false);
    expect(reply.spoken).toBe('The answer has three parts. First, heat matters.');
    const outcome = await reply.rest;
    expect(outcome.error).toBeUndefined();
    expect(outcome.fullText).toBe('The answer has three parts. First, heat matters. Second, pressure matters too. Third, time.');
    expect(outcome.fullText.startsWith(reply.spoken)).toBe(true);
  });

  it('returns nothing spoken when no sentence is finished at the deadline', async () => {
    const fetch = mockAnthropicFetch(() => sseResponse([{ text: 'Slow start. Done.', delayMs: 300 }]));
    const reply = await createBrain(env(), { fetch }).reply(request({ deadlineMs: 60 }));
    expect(reply).toMatchObject({ complete: false, spoken: '' });
    expect((await reply.rest).fullText).toBe('Slow start. Done.');
  });

  it('does not ask for fallbacks on a model without them, or effort on an unknown model', async () => {
    const fetch = mockAnthropicFetch(() => ['Ok.']);
    const brain = createBrain(env({ CLAUDE_EFFORT: 'medium' }), { fetch });
    await brain.reply(request({ model: 'claude-haiku-5-5' }));
    await brain.reply(request({ model: 'some-future-model' }));
    expect(fetch.calls[0]!.body.fallbacks).toBeUndefined();
    expect(fetch.calls[0]!.headers['anthropic-beta'] ?? '').not.toContain('server-side-fallback');
    expect(fetch.calls[0]!.body.output_config).toEqual({ effort: 'medium' });
    expect(fetch.calls[1]!.body.output_config).toBeUndefined();
    expect(fetch.calls[1]!.body.fallbacks).toBeUndefined();
  });

  it('adds web search only when switched on', async () => {
    const fetch = mockAnthropicFetch(() => ['Ok.']);
    await createBrain(env({ WEB_SEARCH: 'on' }), { fetch }).reply(request());
    expect(fetch.calls[0]!.body.tools).toEqual([{ type: 'web_search_20260318', name: 'web_search', max_uses: 2 }]);
  });

  it('resumes a paused turn by sending the assistant content back', async () => {
    const fetch = mockAnthropicFetch((_body: unknown, n: number) =>
      n === 0 ? sseResponse(['Let me check. '], { stopReason: 'pause_turn' }) : sseResponse(['It is sunny.']),
    );
    const reply = await createBrain(env({ WEB_SEARCH: 'on' }), { fetch }).reply(request());
    expect(reply.spoken).toBe('Let me check. It is sunny.');
    expect(fetch.calls).toHaveLength(2);
    const resent = fetch.calls[1]!.body.messages;
    expect(resent[resent.length - 1].role).toBe('assistant');
    expect(fetch.calls[1]!.body.container).toBeUndefined();
  });

  it('names the container a paused turn started on every later request', async () => {
    const fetch = mockAnthropicFetch((_body: unknown, n: number) =>
      n < 2 ? sseResponse([`Part ${n + 1}. `], { stopReason: 'pause_turn', container: 'container_abc123' }) : sseResponse(['Done.']),
    );
    const reply = await createBrain(env({ WEB_SEARCH: 'on' }), { fetch }).reply(request());
    expect(reply.spoken).toBe('Part 1. Part 2. Done.');
    expect(fetch.calls.map((c: { body: { container?: string } }) => c.body.container)).toEqual([undefined, 'container_abc123', 'container_abc123']);
    // Nothing is added to the conversation but the model's own turns.
    expect(fetch.calls[2]!.body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'assistant']);
  });

  it('stops resuming a turn that keeps pausing', async () => {
    const fetch = mockAnthropicFetch(() => sseResponse(['Still looking. '], { stopReason: 'pause_turn' }));
    const outcome = await (await createBrain(env({ WEB_SEARCH: 'on' }), { fetch }).reply(request())).rest;
    expect(fetch.calls).toHaveLength(4);
    expect(outcome.fullText).toBe('Still looking. Still looking. Still looking. Still looking. ');
  });

  it('reports a declined request without speaking partial text', async () => {
    const fetch = mockAnthropicFetch(() =>
      sseResponse([], { stopReason: 'refusal', stopDetails: { type: 'refusal', category: 'general_harms', explanation: null } }),
    );
    const outcome = await (await createBrain(env(), { fetch }).reply(request())).rest;
    expect(outcome.refused).toBe(true);
    expect(outcome.error?.speak).toMatch(/can't help/);
    expect(outcome.error?.detail).toContain('general_harms');
  });

  it('keeps whole sentences when the reply is cut off by the token limit', async () => {
    const fetch = mockAnthropicFetch(() => sseResponse(['One whole sentence. And then half of'], { stopReason: 'max_tokens' }));
    const outcome = await (await createBrain(env(), { fetch }).reply(request())).rest;
    expect(outcome.fullText).toBe('One whole sentence.');
  });

  it('says so when the token limit was used up before any of the answer was written', async () => {
    for (const pieces of [[], ['   ']]) {
      const fetch = mockAnthropicFetch(() => sseResponse(pieces, { stopReason: 'max_tokens' }));
      const outcome = await (await createBrain(env(), { fetch }).reply(request())).rest;
      expect(outcome.fullText).toBe('');
      expect(outcome.error?.speak).toBe('Sorry, that one took more thinking than I have room for. Try asking it more simply.');
      expect(outcome.error?.detail).toMatch(/used all \d+ output tokens/);
    }
  });

  it('turns API errors into something to say plus a detail for the dashboard', async () => {
    const cases: Array<[number, string, RegExp]> = [
      [401, 'authentication_error', /API key was rejected/],
      [403, 'permission_error', /not allowed/],
      [404, 'not_found_error', /was not found/],
      [400, 'invalid_request_error', /rejected that request/],
    ];
    for (const [status, type, speak] of cases) {
      const fetch = mockAnthropicFetch(() => errorResponse(status, type, `${type} from test`));
      const outcome = await (await createBrain(env(), { fetch }).reply(request())).rest;
      expect(outcome.error?.speak).toMatch(speak);
      expect(outcome.error?.detail).toContain(String(status));
      expect(outcome.fullText).toBe('');
    }
  });

  it('builds a system prompt with the date, locale and the owner notes', () => {
    const prompt = buildSystemPrompt(
      request({ context: { locale: 'en-GB', extraInstructions: 'I live in Leeds.' } }),
      Date.UTC(2026, 11, 31, 9),
    );
    expect(prompt).toContain('2026-12-31');
    expect(prompt).toContain('en-GB');
    expect(prompt).toContain('I live in Leeds.');
  });

  it('names commands that work whatever was said before', () => {
    const prompt = buildSystemPrompt(request(), Date.UTC(2026, 11, 31, 9));
    // "Read them again" is passed to Claude when Claude has just asked something; naming the messages always works.
    expect(prompt).toContain('"read my messages again"');
    expect(prompt).not.toContain('read them again');
  });
});
