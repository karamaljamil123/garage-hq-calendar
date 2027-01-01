import { describe, expect, it } from 'vitest';
import { handleAlexa } from '../src/alexa/handler';
import type { VoiceOutcome, VoiceReply } from '../src/types';
import { intent, launch, say, sessionEnded, speechOf } from './helpers/alexa-requests.mjs';
import { makeDeps, type TestDeps, type TestDepsOptions } from './helpers/deps';

/** Drives the skill like a person would: keeps the session attributes between turns. */
function session(options: TestDepsOptions = {}) {
  const deps = makeDeps(options);
  let attributes: Record<string, unknown> = {};
  /** `settle: false` leaves background work running, for tests where Claude is still writing. */
  const send = async (envelope: object, opts: Parameters<typeof handleAlexa>[3] & { settle?: boolean } = {}) => {
    const meta = await deps.store.getMeta();
    const response = await handleAlexa(deps, envelope as never, meta, { startedAt: Date.now(), ...opts });
    if (opts.settle !== false) await deps.settle();
    attributes = response.sessionAttributes ?? {};
    deps.tick(5000);
    return { response, speech: speechOf(response), ended: response.response.shouldEndSession === true, attributes };
  };
  return {
    deps,
    open: (opts: object = {}) => send(launch(opts)),
    say: (words: string, opts: object = {}) => send(say(words, { attributes, ...opts })),
    intent: (name: string, slots: Record<string, string> = {}, opts: object = {}) => send(intent(name, slots, { attributes, ...opts })),
    send,
  };
}

const complete = (fullText: string): VoiceReply => ({ spoken: fullText, complete: true, rest: Promise.resolve({ fullText }) });
const brainSaying = (...answers: string[]) => {
  let i = 0;
  return { brain: { reply: async () => complete(answers[Math.min(i++, answers.length - 1)]!) } };
};

describe('opening the skill', () => {
  it('greets and keeps listening for free speech', async () => {
    const s = session();
    const { response, speech, ended } = await s.open();
    expect(speech).toBe('Claude here. Go ahead.');
    expect(ended).toBe(false);
    expect(response.response.directives).toEqual([
      {
        type: 'Dialog.ElicitSlot',
        slotToElicit: 'query',
        updatedIntent: { name: 'ChatIntent', confirmationStatus: 'NONE', slots: { query: { name: 'query', confirmationStatus: 'NONE' } } },
      },
    ]);
    expect((await s.deps.store.getMeta()).ownerUserId).toBe('amzn1.ask.account.TESTUSER');
  });

  it('keeps the Alexa user id current, since re-enabling the skill issues a new one', async () => {
    const s = session();
    await s.open();
    await s.open({ userId: 'amzn1.ask.account.AFTER-REENABLE' });
    expect((await s.deps.store.getMeta()).ownerUserId).toBe('amzn1.ask.account.AFTER-REENABLE');
  });

  it('works as a mailbox when there is no Claude API key', async () => {
    const s = session({ brainAvailable: false });
    expect((await s.open()).speech).toMatch(/Claude Bridge is on\. There are no new messages\./);
    expect((await s.say('what is the weather')).speech).toMatch(/has no Claude API key/);
    expect((await s.intent('AMAZON.HelpIntent')).speech).toMatch(/Live answers need a Claude API key/);
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    expect((await s.open()).speech).toBe('Message from Claude Code, just now. Tests are green. That is everything.');
  });

  it('acknowledges the end of a session silently and records skill errors', async () => {
    const s = session();
    expect((await s.send(sessionEnded())).response).toEqual({ version: '1.0', response: {} });
    await s.send({ ...sessionEnded(), request: { type: 'SessionEndedRequest', reason: 'ERROR', error: { type: 'INVALID_RESPONSE', message: 'bad directive' } } });
    expect((await s.deps.store.getMeta()).lastError?.message).toBe('INVALID_RESPONSE: bad directive');
  });
});

describe('messages from Claude sessions', () => {
  it('reads urgent messages first, then oldest first, exactly once', async () => {
    const s = session();
    await s.deps.store.addMessage({ text: 'The report is drafted.', from: 'Cowork' });
    s.deps.tick(3 * 60_000);
    await s.deps.store.addMessage({ text: 'The build **passed** ✅', from: 'Claude Code' });
    await s.deps.store.addMessage({ text: 'Production is down.', from: 'Claude Code', urgent: true });
    const first = await s.open();
    expect(first.speech).toBe(
      'You have 3 new messages. First, from Claude Code, just now. Production is down. Next, from Cowork, 3 minutes ago. The report is drafted. Next, from Claude Code, just now. The build passed That is everything. What would you like to ask?',
    );
    expect(first.response.response.card?.content).toContain('Cowork: The report is drafted.');
    expect((await s.open()).speech).toBe('Claude here. Go ahead.');
    expect((await s.say('read my messages')).speech).toBe('No new messages.');
    expect((await s.say('read my messages again')).speech).toMatch(/^Here are your last 3 messages again\./);
    // Alexa may match "read my messages again" to its own intent instead of handing over the words.
    const again = await s.intent('ReadAgainIntent');
    expect(again.speech).toMatch(/^Here are your last 3 messages again\./);
    expect(again.speech).toMatch(/That is everything\. What would you like to ask\?$/);
    expect((await s.intent('ReadAgainIntent', {}, { newSession: true })).speech).not.toMatch(/By the way/);
  });

  it('reads a long backlog in parts and holds questions until the messages are done', async () => {
    const s = session();
    const long = 'This sentence is here to make the message long. '.repeat(28);
    for (let i = 0; i < 4; i += 1) await s.deps.store.addMessage({ text: `Number ${i + 1}. ${long}`, from: 'Claude' });
    await s.deps.store.addMessage({ text: 'Ready to ship?', from: 'Claude Code', kind: 'question' });
    const first = await s.open();
    expect(first.speech).toMatch(/You have 4 new messages\./);
    expect(first.speech).toMatch(/There (is 1 more|are \d more)\. Say read my messages to hear (it|them)\.$/);
    expect(first.speech).not.toMatch(/That is everything/);
    expect(first.speech).not.toMatch(/Ready to ship/);
    expect(first.attributes.awaiting).toBeUndefined();
    let last = first;
    for (let i = 0; i < 4 && !last.attributes.awaiting; i += 1) last = await s.say('read my messages');
    expect(last.speech).toMatch(/Claude Code has a question for you\. Ready to ship\?/);
  });

  it('mentions waiting messages on a one-shot request, but not while reading them', async () => {
    const s = session();
    await s.deps.store.addMessage({ text: 'One.', from: 'Claude' });
    await s.deps.store.addMessage({ text: 'Two.', from: 'Claude' });
    const oneShot = await s.intent('LeadWhatIntent', { query: 'is two plus two' }, { newSession: true });
    expect(oneShot.speech).toBe('You said: What is two plus two By the way, you have 2 messages waiting. Say read my messages.');
    const inSession = await s.say('and three plus three');
    expect(inSession.speech).not.toMatch(/By the way/);
    const read = await s.intent('ReadMessagesIntent', {}, { newSession: true });
    expect(read.speech).toMatch(/^You have 2 new messages\./);
    expect(read.speech).not.toMatch(/By the way/);
  });
});

describe('questions from Claude sessions', () => {
  const withQuestion = async (options: TestDepsOptions = {}) => {
    const s = session(options);
    const q = await s.deps.store.addMessage({ text: 'Should I merge the pull request?', from: 'Claude Code', kind: 'question' });
    return { s, q };
  };

  it('asks, records the spoken answer, and moves on', async () => {
    const { s, q } = await withQuestion();
    const asked = await s.open();
    expect(asked.speech).toBe('Claude Code has a question for you. Should I merge the pull request?');
    expect(asked.attributes.awaiting).toEqual({ kind: 'answer', id: q.id });
    expect(asked.response.response.reprompt?.outputSpeech.ssml).toContain('What should I tell Claude Code?');
    const answered = await s.say('yes but squash the commits first');
    expect(answered.speech).toBe("Thanks. I'll pass that on to Claude Code. Anything else?");
    expect(answered.attributes.awaiting).toBeUndefined();
    const stored = await s.deps.store.getMessage(q.id);
    expect(stored?.answer).toBe('Yes but squash the commits first');
    expect(s.deps.brainCalls).toHaveLength(0);
  });

  it('takes "no", "yes" and command-like words as the answer', async () => {
    for (const [name, slots, expected] of [
      ['AMAZON.NoIntent', {}, 'No'],
      ['AMAZON.YesIntent', {}, 'Yes'],
      ['ChatIntent', { query: 'read my messages' }, 'Read my messages'],
      ['LeadWhatIntent', { query: 'about tomorrow instead' }, 'What about tomorrow instead'],
      ['NoteIntent', { note: 'wait for the review' }, 'Wait for the review'],
    ] as const) {
      const { s, q } = await withQuestion();
      await s.open();
      await s.intent(name, slots);
      expect((await s.deps.store.getMessage(q.id))?.answer).toBe(expected);
    }
  });

  it('explains how to answer instead of passing "what should I say" on as the answer', async () => {
    const { s, q } = await withQuestion();
    await s.open();
    for (const words of ['what should i say', 'What do I say?', 'how do i answer', 'what can i do now', 'how do I reply', 'okay what do i say', 'what should i say please', 'um what should i say', 'what do i say claude']) {
      const helped = await s.say(words);
      expect(helped.speech, words).toMatch(/^Just say your answer for Claude Code, or say skip\./);
      expect(helped.attributes.awaiting, words).toEqual({ kind: 'answer', id: q.id });
    }
    expect((await s.deps.store.getMessage(q.id))?.answer).toBeUndefined();
    // With more words it is an answer after all.
    await s.say('what should i say to the reviewers first');
    expect((await s.deps.store.getMessage(q.id))?.answer).toBe('What should i say to the reviewers first');
    // And so it is with a request wrapped around it.
    const wrapped = await withQuestion();
    await wrapped.s.open();
    await wrapped.s.say('i said what do i do');
    expect((await wrapped.s.deps.store.getMessage(wrapped.q.id))?.answer).toBe('I said what do i do');
  });

  it('can be skipped, repeated, or left for later', async () => {
    const { s, q } = await withQuestion();
    await s.open();
    const repeated = await s.say('say that again');
    expect(repeated.speech).toBe('Claude Code has a question for you. Should I merge the pull request?');
    expect(repeated.attributes.awaiting).toEqual({ kind: 'answer', id: q.id });
    const help = await s.intent('AMAZON.HelpIntent');
    expect(help.speech).toBe(
      'Just say your answer for Claude Code, or say skip. If your answer is a word like stop, cancel or skip, say: my answer is, and then the word.',
    );
    expect((await s.say('help')).speech).toMatch(/^Just say your answer for Claude Code/);
    const unheard = await s.intent('AMAZON.FallbackIntent');
    expect(unheard.speech).toBe(
      "Sorry, I didn't catch an answer. If you gave one, say it again starting with: my answer is. Claude Code asked: Should I merge the pull request?",
    );
    expect(unheard.attributes.awaiting).toEqual({ kind: 'answer', id: q.id });
    // A command with no words of its own cannot be passed on, and must not be acted on either.
    const command = await s.intent('ReadMessagesIntent');
    expect(command.speech).toMatch(/^Sorry, I didn't catch an answer\./);
    expect(command.attributes.awaiting).toEqual({ kind: 'answer', id: q.id });
    expect((await s.deps.store.getMessage(q.id))?.answer).toBeUndefined();

    // "Stop" leaves the question waiting for next time, and says so.
    const stopped = await s.intent('AMAZON.StopIntent');
    expect(stopped.speech).toBe("Okay. I have not answered Claude Code's question.");
    expect(stopped.ended).toBe(true);
    expect((await s.deps.store.getMessage(q.id))?.deliveredAt).toBeUndefined();
    expect((await s.open()).attributes.awaiting).toEqual({ kind: 'answer', id: q.id });

    const skipped = await s.say('skip that');
    expect(skipped.speech).toBe("Okay, I'll leave that one. Anything else?");
    const after = await s.deps.store.getMessage(q.id);
    expect(after?.deliveredAt).toBeDefined();
    expect(after?.answer).toBeUndefined();
    expect((await s.open()).speech).toBe('Claude here. Go ahead.');
  });

  it('ends on a spoken "cancel" without recording it, and says the question is still open', async () => {
    for (const words of ['cancel', 'never mind', 'claude stop']) {
      const { s, q } = await withQuestion();
      await s.open();
      const stopped = await s.say(words);
      expect(stopped.speech).toBe("Okay. I have not answered Claude Code's question.");
      expect(stopped.ended).toBe(true);
      expect((await s.deps.store.getMessage(q.id))?.answer).toBeUndefined();
    }
  });

  it('passes on "my answer is ..." word for word, even when the words are a command', async () => {
    for (const [name, slots, expected] of [
      ['AnswerIntent', { answer: 'cancel' }, 'Cancel'],
      ['AnswerIntent', { answer: 'skip it' }, 'Skip it'],
      ['ChatIntent', { query: 'my answer is stop' }, 'Stop'],
      ['ChatIntent', { query: 'the answer is repeat that' }, 'Repeat that'],
      // Commands whose words are known are answers too.
      ['AMAZON.StartOverIntent', {}, 'Start over'],
      ['SetModelIntent', { model: 'haiku' }, 'Use haiku'],
      ['NoteForCodeIntent', { note: 'stop' }, 'Stop'],
    ] as const) {
      const { s, q } = await withQuestion();
      await s.open();
      const answered = await s.intent(name, slots);
      expect(answered.speech, name).toBe("Thanks. I'll pass that on to Claude Code. Anything else?");
      expect(answered.ended, name).toBe(false);
      expect((await s.deps.store.getMessage(q.id))?.answer, name).toBe(expected);
    }
    // With no question waiting, the same words are simply said to Claude.
    const s = session();
    expect((await s.intent('AnswerIntent', { answer: 'forty two' })).speech).toBe('You said: Forty two');
  });

  it('asks several questions one at a time', async () => {
    const { s } = await withQuestion();
    const second = await s.deps.store.addMessage({ text: 'Which region?', from: 'Cowork', kind: 'question' });
    await s.open();
    const next = await s.say('yes');
    expect(next.speech).toBe("Thanks. I'll pass that on to Claude Code. One more. Cowork has a question for you. Which region?");
    expect(next.attributes.awaiting).toEqual({ kind: 'answer', id: second.id });
    expect((await s.say('europe')).speech).toBe("Thanks. I'll pass that on to Cowork. Anything else?");
  });

  it('stops asking after a day', async () => {
    const { s, q } = await withQuestion();
    s.deps.tick(25 * 60 * 60 * 1000);
    expect((await s.open()).speech).toBe('Claude here. Go ahead.');
    expect((await s.deps.store.getMessage(q.id))?.deliveredAt).toBeDefined();
  });
});

describe('voice notes for Claude sessions', () => {
  it('saves a note in one breath or in two', async () => {
    const s = session();
    expect((await s.intent('NoteIntent', { note: 'the staging password changed' })).speech).toBe('Noted. Your Claudes will see it.');
    expect((await s.say('tell claude code to rerun the tests')).speech).toBe('Noted. Your Claudes will see it.');
    const prompt = await s.say('take a note');
    expect(prompt.speech).toBe('What should the note say?');
    expect(prompt.attributes.awaiting).toEqual({ kind: 'note' });
    expect((await s.say('what time does the bakery open')).speech).toBe('Noted. Your Claudes will see it.');
    const notes = await s.deps.store.takeNotes({ peek: true });
    expect(notes.map((n) => n.text)).toEqual(['The staging password changed', 'For Claude Code: Rerun the tests', 'What time does the bakery open']);
    expect(s.deps.brainCalls).toHaveLength(0);
  });

  it('lets "stop" abandon a note', async () => {
    const s = session();
    await s.say('take a note');
    const stopped = await s.say('never mind');
    expect(stopped.speech).toBe('Okay, no note taken.');
    expect(stopped.ended).toBe(true);
    await s.say('take a note');
    const no = await s.intent('AMAZON.NoIntent');
    expect(no.speech).toBe('Okay, no note taken.');
    expect(no.ended).toBe(false);
    expect(no.attributes.awaiting).toBeUndefined();
    expect(await s.deps.store.countUnreadNotes()).toBe(0);
  });

  it('keeps the words of a note that happen to be a command', async () => {
    const s = session();
    // "Tell Claude Code to stop" is a message for Claude Code, not a request to leave.
    const stop = await s.intent('NoteForCodeIntent', { note: 'stop' });
    expect(stop.speech).toBe('Noted. Your Claudes will see it.');
    expect(stop.ended).toBe(false);
    expect((await s.intent('NoteIntent', { note: 'cancel the friday deploy' })).ended).toBe(false);
    expect((await s.deps.store.takeNotes({ peek: true })).map((n) => n.text)).toEqual(['For Claude Code: Stop', 'Cancel the friday deploy']);
  });

  it('asks for the note when only politeness followed, and keeps the addressee of a note said in two parts', async () => {
    const s = session();
    const asked = await s.intent('NoteIntent', { note: 'please' });
    expect(asked.speech).toBe('What should the note say?');
    expect(asked.attributes.awaiting).toEqual({ kind: 'note' });
    expect((await s.intent('NoteForCodeIntent', { note: 'rerun the tests' })).speech).toBe('Noted. Your Claudes will see it.');
    await s.say('take a note please');
    // Repeating the command with the content is still one note, not "Take a note buy milk".
    await s.say('take a note buy milk');
    await s.say('make a note');
    await s.say('tell cowork to draft the summary');
    expect((await s.deps.store.takeNotes({ peek: true })).map((n) => n.text)).toEqual([
      'For Claude Code: Rerun the tests',
      'Buy milk',
      'For Cowork: Draft the summary',
    ]);
  });
});

describe('talking to Claude', () => {
  it('passes the question and earlier turns to Claude and speaks the answer', async () => {
    const s = session({ ...brainSaying('Paris.', 'About two million.'), env: { VOICE_INSTRUCTIONS: 'I live in Leeds.' } });
    const one = await s.say('what is the capital of france');
    expect(one.speech).toBe('Paris.');
    expect(one.response.response.card).toEqual({ type: 'Simple', title: 'Claude', content: 'You: What is the capital of france\n\nClaude: Paris.' });
    await s.say('how many people live there');
    expect(s.deps.brainCalls[1]).toMatchObject({
      text: 'How many people live there',
      model: 'claude-opus-5-6',
      history: [
        { role: 'user', text: 'What is the capital of france' },
        { role: 'assistant', text: 'Paris.' },
      ],
      context: { locale: 'en-US', extraInstructions: 'I live in Leeds.' },
    });
    expect(s.deps.brainCalls[1]!.deadlineMs).toBeGreaterThan(5000);
  });

  it('treats one-shot question words as part of the question', async () => {
    const s = session();
    await s.intent('LeadHowIntent', { query: 'far is the moon' });
    await s.intent('LeadTellMeIntent', { query: 'a joke about cats' });
    expect(s.deps.brainCalls.map((c) => c.text)).toEqual(['How far is the moon', 'Tell me a joke about cats']);
  });

  it('knows a "no" from a goodbye', async () => {
    const s = session(brainSaying('Do you want the long version?', 'Fine, the short one then.'));
    const asked = await s.say('explain photosynthesis');
    expect(asked.attributes.asked).toBe(true);
    const no = await s.intent('AMAZON.NoIntent');
    expect(no.ended).toBe(false);
    expect(s.deps.brainCalls[1]!.text).toBe('No');
    // The answer was a statement, so now "no" means goodbye.
    expect((await s.intent('AMAZON.NoIntent')).ended).toBe(true);
    expect(s.deps.brainCalls).toHaveLength(2);
  });

  it('still takes "no" as an answer for Claude after an aside', async () => {
    type S = ReturnType<typeof session>;
    for (const aside of [(s: S) => s.say('what was that'), (s: S) => s.say('help'), (s: S) => s.say('status'), (s: S) => s.intent('AMAZON.RepeatIntent'), (s: S) => s.intent('ChatIntent', {})]) {
      const s = session(brainSaying('Sure. Do you want the long version?', 'Short it is.'));
      expect((await s.say('tell me about bread')).attributes.asked).toBe(true);
      expect((await aside(s)).attributes.asked).toBe(true);
      const no = await s.say('no');
      expect(no.ended).toBe(false);
      expect(no.speech).toBe('Short it is.');
      expect(s.deps.brainCalls[1]!.text).toBe('No');
    }
  });

  it('keeps Claude\'s question open when the answer to it could not be passed on', async () => {
    const failure: VoiceOutcome = { fullText: '', error: { speak: 'I could not reach Claude just now. Please try again.', detail: 'fetch failed' } };
    const replies: VoiceReply[] = [complete('Sure. Do you want the long version?'), { spoken: '', complete: true, rest: Promise.resolve(failure) }, complete('   '), complete('Short it is.')];
    let i = 0;
    const s = session({ brain: { reply: async () => replies[Math.min(i++, replies.length - 1)]! } });
    expect((await s.say('tell me about bread')).attributes.asked).toBe(true);
    // Claude could not be reached, then came up empty: the question still stands, so "no" is still its answer.
    const failed = await s.say('no');
    expect(failed.speech).toBe('I could not reach Claude just now. Please try again.');
    expect(failed.attributes.asked).toBe(true);
    const empty = await s.say('no');
    expect(empty.speech).toBe('Sorry, I came up empty on that one. Try asking again.');
    expect(empty.ended).toBe(false);
    expect(empty.attributes.asked).toBe(true);
    expect((await s.say('what was that')).speech).toBe('Sure. Do you want the long version?');
    const no = await s.say('no');
    expect(no.speech).toBe('Short it is.');
    expect(no.ended).toBe(false);
    expect(s.deps.brainCalls.map((c) => c.text)).toEqual(['Tell me about bread', 'No', 'No', 'No']);
    // The answer was a statement, so now "no" is a goodbye again.
    expect((await s.say('no')).ended).toBe(true);
  });

  it('lets go of Claude\'s question once something else was said and done', async () => {
    type S = ReturnType<typeof session>;
    for (const other of [(s: S) => s.say('take a note buy milk'), (s: S) => s.say('read my messages'), (s: S) => s.say('use haiku')]) {
      const s = session(brainSaying('Sure. Do you want the long version?', 'Short it is.'));
      await s.say('tell me about bread');
      expect((await other(s)).attributes.asked).toBeUndefined();
      expect((await s.say('no')).ended).toBe(true);
      expect(s.deps.brainCalls).toHaveLength(1);
    }
  });

  it('takes a pick by description as an answer after Claude asked, and a model by name as a command', async () => {
    for (const words of ['go with the cheapest', 'use the cheapest', 'use the middle one', 'use the fast one', 'switch to the usual one']) {
      const s = session(brainSaying('I found three flights. Which one should I look at?', 'Looking at that one.'));
      await s.say('find me a flight to lisbon');
      expect((await s.say(words)).speech, words).toBe('Looking at that one.');
      expect((await s.deps.store.latestConversation())?.model, words).toBeUndefined();
    }
    // However Alexa passes the words on: its own model intent says "use the fast one" too.
    const viaIntent = session(brainSaying('I found three flights. Which one should I look at?', 'Looking at that one.'));
    await viaIntent.say('find me a flight to lisbon');
    expect((await viaIntent.intent('SetModelIntent', { model: 'the fast one' })).speech).toBe('Looking at that one.');
    expect(viaIntent.deps.brainCalls[1]!.text).toBe('Use the fast one');
    expect((await viaIntent.intent('SetModelIntent', { model: 'the fast one' })).speech).toMatch(/Haiku/);
    // So does "use the second one" or "use the best": words that are no model command when they arrive as free speech.
    for (const model of ['the second one', 'that one', 'the best', 'the cheapest', 'a haiku']) {
      const picked = session(brainSaying('I found three flights. Which one should I look at?', 'Looking at that one.'));
      await picked.say('find me a flight to lisbon');
      expect((await picked.intent('SetModelIntent', { model })).speech, model).toBe('Looking at that one.');
      expect(picked.deps.brainCalls[1]!.text, model).toBe(`Use ${model}`);
      expect((await picked.deps.store.latestConversation())?.model, model).toBeUndefined();
    }
    // A model's name, or the bare word that "use the fast model" leaves in the slot, still switches the model.
    for (const [model, label] of [['haiku', /Haiku/], ['fast', /Haiku/], ['the sonnet model', /Sonnet/], ['default', /^Okay, I'll use Claude /]] as const) {
      const named = session(brainSaying('I found three flights. Which one should I look at?'));
      await named.say('find me a flight to lisbon');
      expect((await named.intent('SetModelIntent', { model })).speech, model).toMatch(label);
      expect(named.deps.brainCalls, model).toHaveLength(1);
    }
    // With nothing asked, Alexa's intent is carried out as before.
    expect((await session().intent('SetModelIntent', { model: 'the best' })).speech).toMatch(/Opus/);
    const s = session(brainSaying('Which one should I look at?'));
    await s.say('find me a flight');
    expect((await s.say('use haiku')).speech).toMatch(/Haiku/);
    expect((await s.deps.store.latestConversation())?.model).toBe('claude-haiku-5-5');
    for (const words of ['use the fast model', 'use the default', 'set the model to the fastest']) {
      const named = session(brainSaying('Which one should I look at?'));
      await named.say('find me a flight');
      expect((await named.say(words)).speech, words).toMatch(/^Okay, I'll use Claude /);
    }
    // With nothing asked, a description is still a way to choose the model.
    const plain = session();
    expect((await plain.say('use the fast one')).speech).toMatch(/Haiku/);
  });

  it('hears "yes read them" after Claude offered to read something as an answer for Claude', async () => {
    for (const words of ['yes read them', 'read them', 'sure read them out', 'read those to me']) {
      const s = session(brainSaying('I wrote three limericks. Shall I read them?', 'There once was a cat.'));
      await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
      await s.say('write three limericks about my cat');
      expect((await s.say(words)).speech, words).toBe('There once was a cat.');
    }
    // Naming the messages always reads them, and so does "read them" when Claude asked nothing.
    const s = session(brainSaying('I wrote three limericks. Shall I read them?'));
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    await s.say('write three limericks about my cat');
    expect((await s.say('yes read my messages')).speech).toMatch(/^Message from Claude Code/);
    const plain = session();
    await plain.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    expect((await plain.say('read them')).speech).toMatch(/^Message from Claude Code/);
  });

  it('ends on stop words and thanks, but not on questions that contain them', async () => {
    const s = session();
    expect((await s.say('how do i stop hiccups')).ended).toBe(false);
    const thanks = await s.say('thank you');
    expect(thanks.speech).toBe("You're welcome.");
    expect(thanks.ended).toBe(true);
    expect(thanks.response.response.directives).toBeUndefined();
    expect((await s.say('goodbye')).speech).toBe('Okay.');
    expect((await s.intent('AMAZON.CancelIntent')).ended).toBe(true);
    expect(s.deps.brainCalls).toHaveLength(1);
  });

  it('switches model by voice and back', async () => {
    const s = session({ env: { CLAUDE_MODEL: 'sonnet' } });
    await s.say('hello');
    expect((await s.say('use the fast one')).speech).toBe("Okay, I'll use Claude Haiku 5.5 from now on.");
    await s.say('hello again');
    expect((await s.intent('SetModelIntent', { model: 'fable' })).speech).toBe("Okay, I'll use Claude Fable 5.2 from now on.");
    await s.say('and again');
    expect((await s.say('use the default model')).speech).toBe("Okay, I'll use Claude Sonnet 5.6 from now on.");
    await s.say('last one');
    expect(s.deps.brainCalls.map((c) => c.model)).toEqual(['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-sonnet-5-6']);
    // "Use the default" as Alexa resolves it: back to the configured model, not pinned to one.
    await s.intent('SetModelIntent', { model: 'haiku' });
    const slot = { name: 'model', value: 'the default', resolutions: { resolutionsPerAuthority: [{ status: { code: 'ER_SUCCESS_MATCH' }, values: [{ value: { name: 'default', id: 'default' } }] }] } };
    const back = await s.send({ ...intent('SetModelIntent'), request: { ...intent('SetModelIntent').request, intent: { name: 'SetModelIntent', slots: { model: slot } } } });
    expect(back.speech).toBe("Okay, I'll use Claude Sonnet 5.6 from now on.");
    expect((await s.deps.store.latestConversation())?.model).toBeUndefined();
    // Wanting something quick is a request to Claude, not a model switch.
    expect((await s.say('i want the quick version')).speech).toBe('You said: I want the quick version');
    expect((await s.say('which model are you using')).speech).toMatch(/I'm using Claude Sonnet 5\.6\./);
  });

  it('forgets on request, and after a long silence', async () => {
    const s = session();
    await s.say('my dog is called biscuit');
    expect((await s.say('start over')).speech).toBe('Okay, fresh start. What would you like to talk about?');
    await s.say('what is my dog called');
    expect(s.deps.brainCalls[1]!.history).toEqual([]);
    await s.say('and my cat');
    expect(s.deps.brainCalls[2]!.history).toHaveLength(2);
    s.deps.tick(5 * 60 * 60 * 1000);
    await s.say('do you remember my dog');
    expect(s.deps.brainCalls[3]!.history).toEqual([]);
  });

  it('repeats, helps, and admits when it did not catch something', async () => {
    const s = session(brainSaying('The answer is forty two.'));
    expect((await s.say('repeat that')).speech).toBe("I haven't said anything yet.");
    await s.say('what is the answer');
    expect((await s.intent('AMAZON.RepeatIntent')).speech).toBe('The answer is forty two.');
    expect((await s.say('help')).speech).toMatch(/^Ask me anything and Claude will answer\./);
    expect((await s.intent('AMAZON.RepeatIntent')).speech).toBe('The answer is forty two.');
    expect((await s.intent('AMAZON.FallbackIntent')).speech).toBe("Sorry, I didn't catch that.");
    expect((await s.intent('ChatIntent', {})).speech).toBe("Sorry, I didn't catch that.");
    expect((await s.say('status')).speech).toMatch(/Claude Bridge is connected, and I'm using Claude Opus 5\.6\. 0 messages waiting for you, and 0 notes/);
  });

  it('speaks symbols safely and never reads markdown aloud', async () => {
    const s = session(brainSaying('Use **AT&T** if x < 5:\n- first\n- second'));
    const { response, speech } = await s.say('which carrier');
    expect(response.response.outputSpeech?.ssml).toBe('<speak>Use AT&amp;T if x &lt; 5: first. second</speak>');
    expect(speech).toBe('Use AT&T if x < 5: first. second');
  });

  it('reports Claude errors in plain words and keeps a record', async () => {
    const outcome: VoiceOutcome = { fullText: '', error: { speak: 'Claude is rate limited right now. Try again in a minute.', detail: '429 rate_limit_error' } };
    const s = session({ brain: { reply: async () => ({ spoken: '', complete: true, rest: Promise.resolve(outcome) }) } });
    expect((await s.say('hello')).speech).toBe('Claude is rate limited right now. Try again in a minute.');
    expect((await s.deps.store.getMeta()).lastError).toMatchObject({ where: 'claude', message: '429 rate_limit_error' });
    const empty = session(brainSaying('   '));
    expect((await empty.say('hello')).speech).toBe('Sorry, I came up empty on that one. Try asking again.');
    // An answer with nothing a speaker can say is empty too, and is not kept in the conversation.
    const symbols = session(brainSaying('👍 ***'));
    expect((await symbols.say('hello')).speech).toBe('Sorry, I came up empty on that one. Try asking again.');
    expect((await symbols.deps.store.latestConversation())?.turns ?? []).toEqual([]);
    const broken = session({ brain: { reply: async () => Promise.reject(new Error('boom')) } });
    expect((await broken.say('hello')).speech).toBe('Sorry, something went wrong on the bridge. Please try again.');
    expect((await broken.deps.store.getMeta()).lastError).toMatchObject({ where: 'alexa-handler', message: 'boom' });
  });
});

describe('answers that do not fit in one turn', () => {
  it('speaks what is ready at the deadline and the rest on "continue"', async () => {
    let finish!: (outcome: VoiceOutcome) => void;
    const rest = new Promise<VoiceOutcome>((resolve) => (finish = resolve));
    const s = session({ brain: { reply: async () => ({ spoken: 'Bread takes three steps.', complete: false, rest }) } });
    const first = await s.send(say('how do i make bread'), { settle: false });
    expect(first.speech).toBe('Bread takes three steps. There is more. Say continue to hear the rest.');
    expect((await s.deps.store.latestConversation())?.pending).toMatchObject({ done: false });

    const waiting = await s.send(intent('ContinueIntent'), { deadlineMs: 1200, settle: false });
    expect(waiting.speech).toBe('Still working on it. Say continue again in a moment.');

    finish({ fullText: 'Bread takes three steps. Mix, rest, then bake. Enjoy it warm.' });
    await s.deps.settle();
    const done = await s.say('yes');
    expect(done.speech).toBe('Mix, rest, then bake. Enjoy it warm.');
    expect(s.deps.brainCalls).toHaveLength(1);
    const conversation = await s.deps.store.latestConversation();
    expect(conversation?.pending).toBeUndefined();
    expect(conversation?.turns.map((t) => [t.role, t.text, t.partial])).toEqual([
      ['user', 'How do i make bread', undefined],
      ['assistant', 'Bread takes three steps. Mix, rest, then bake. Enjoy it warm.', undefined],
    ]);
    // With nothing left over, "continue" is simply passed to Claude.
    await s.send(say('continue'), { settle: false });
    expect(s.deps.brainCalls).toHaveLength(2);
    expect(s.deps.brainCalls[1]!.text).toBe('Continue');
  });

  it('says so when nothing is ready yet, and passes on a late failure', async () => {
    const outcome: VoiceOutcome = { fullText: '', error: { speak: 'Claude took too long to answer. Please try again.', detail: 'timeout' } };
    const s = session({ brain: { reply: async () => ({ spoken: '', complete: false, rest: Promise.resolve(outcome) }) } });
    expect((await s.say('summarise war and peace')).speech).toBe("I'm still working on that. Say continue in a moment.");
    expect((await s.say('continue')).speech).toBe('Claude took too long to answer. Please try again.');
    expect((await s.deps.store.getMeta()).lastError?.where).toBe('claude');
  });

  it('says so when a late answer turns out to be empty', async () => {
    const s = session({ brain: { reply: async () => ({ spoken: '', complete: false, rest: Promise.resolve({ fullText: '' }) }) } });
    expect((await s.say('think hard about this')).speech).toBe("I'm still working on that. Say continue in a moment.");
    expect((await s.say('continue')).speech).toBe('Sorry, I came up empty on that one. Try asking again.');
    expect((await s.deps.store.latestConversation())?.pending).toBeUndefined();
  });

  it('gives up on an answer whose background work never reports back', async () => {
    const never = new Promise<VoiceOutcome>(() => undefined);
    let calls = 0;
    const s = session({
      brain: { reply: async (req) => (calls++ === 0 ? { spoken: 'It begins.', complete: false, rest: never } : complete(`You said: ${req.text}`)) },
    });
    await s.send(say('tell me a long story'), { settle: false });
    expect((await s.send(intent('ContinueIntent'), { deadlineMs: 1000, settle: false })).speech).toBe('Still working on it. Say continue again in a moment.');
    s.deps.tick(60_000);
    const started = Date.now();
    const lost = await s.send(intent('ContinueIntent'), { settle: false });
    expect(lost.speech).toBe('Sorry, I lost the rest of that answer. Please ask again.');
    expect(Date.now() - started).toBeLessThan(1000);
    expect((await s.deps.store.latestConversation())?.pending).toBeUndefined();
    // The next "continue" is an ordinary request again instead of the same apology for ever.
    expect((await s.send(say('continue'), { settle: false })).speech).toBe('You said: Continue');
  });

  it('splits a very long answer into parts', async () => {
    const sentence = 'This is one sentence of a long answer about bread. ';
    const s = session(brainSaying(sentence.repeat(120).trim()));
    const first = await s.say('tell me everything about bread');
    expect(first.speech.endsWith('Say continue for more.')).toBe(true);
    expect(first.speech.length).toBeLessThan(2500);
    let spoken = first.speech.replace(' Say continue for more.', '');
    for (let i = 0; i < 5; i += 1) {
      const next = await s.intent('ContinueIntent');
      spoken += ` ${next.speech.replace(' Say continue for more.', '')}`;
      if (!next.speech.endsWith('Say continue for more.')) break;
    }
    expect(spoken).toBe(sentence.repeat(120).trim());
    expect(s.deps.brainCalls).toHaveLength(1);
  });

  it('drops the leftover when the user moves on to something else', async () => {
    const rest = Promise.resolve<VoiceOutcome>({ fullText: 'Part one. Part two.' });
    let calls = 0;
    const s = session({
      brain: { reply: async (req) => (calls++ === 0 ? { spoken: 'Part one.', complete: false, rest } : complete(`You said: ${req.text}`)) },
    });
    await s.say('first question');
    expect((await s.say('what about cheese')).speech).toBe('You said: What about cheese');
    expect((await s.deps.store.latestConversation())?.pending).toBeUndefined();
  });
});

describe('taking up what the Echo just offered', () => {
  const sentence = 'This is one sentence of a long answer about bread. ';
  const longAnswer = sentence.repeat(120).trim();

  it('reads on after "say continue" when the answer is yes', async () => {
    for (const reply of [(s: ReturnType<typeof session>) => s.intent('AMAZON.YesIntent'), (s: ReturnType<typeof session>) => s.say('okay'), (s: ReturnType<typeof session>) => s.say('yes please')]) {
      const s = session(brainSaying(longAnswer));
      const first = await s.say('tell me everything about bread');
      expect(first.attributes.offer).toBe('continue');
      const next = await reply(s);
      expect(next.speech.startsWith('This is one sentence of a long answer')).toBe(true);
      expect(next.speech.endsWith('Say continue for more.')).toBe(true);
      expect(s.deps.brainCalls).toHaveLength(1);
    }
  });

  it('takes "next", "keep reading" and "what\'s the rest" as continue', async () => {
    for (const words of ['next', 'keep reading', "what's the rest", 'go on', 'read on']) {
      const s = session(brainSaying(longAnswer));
      await s.say('tell me everything about bread');
      const next = await s.say(words);
      expect(next.speech.startsWith('This is one sentence of a long answer'), words).toBe(true);
      expect(s.deps.brainCalls, words).toHaveLength(1);
    }
  });

  it('takes "uh huh", "mm hmm" and "of course" as yes to what was offered', async () => {
    for (const words of ['uh huh', 'Uh-huh', 'mm hmm', 'Mm-hmm.', 'mhm', 'of course', 'please do', 'uh huh please', 'yes claude', 'sure please']) {
      const s = session(brainSaying(longAnswer));
      await s.say('tell me everything about bread');
      const next = await s.say(words);
      expect(next.speech.startsWith('This is one sentence of a long answer'), words).toBe(true);
      expect(next.speech.endsWith('Say continue for more.'), words).toBe(true);
      expect(s.deps.brainCalls, words).toHaveLength(1);
    }
  });

  it('takes more ways of asking for the rest', async () => {
    for (const words of ['yes please continue', 'go on then', 'next part', 'the rest of it', 'continue on', 'so continue', 'please do continue', 'yes please go on', 'and']) {
      const s = session(brainSaying(longAnswer));
      await s.say('tell me everything about bread');
      const next = await s.say(words);
      expect(next.speech.startsWith('This is one sentence of a long answer'), words).toBe(true);
      expect(s.deps.brainCalls, words).toHaveLength(1);
    }
  });

  it('hears a "yes" with nothing on offer as something said to Claude', async () => {
    const s = session();
    expect((await s.say('yes')).speech).toBe('You said: Yes');
    expect((await s.intent('AMAZON.YesIntent')).speech).toBe('You said: Yes.');
    // The offer belongs to the turn it was made in: "okay" in a later session is not "continue".
    const later = session(brainSaying(longAnswer, 'Fine.'));
    await later.say('tell me everything about bread');
    const okay = await later.say('okay', { attributes: {}, newSession: true });
    expect(okay.speech).toBe('Fine.');
    expect(later.deps.brainCalls[1]!.text).toBe('Okay');
    expect((await later.deps.store.latestConversation())?.pending).toBeUndefined();
  });

  it('forgets the unread rest of an answer after half an hour', async () => {
    const s = session(brainSaying(longAnswer, 'A fresh answer.'));
    await s.say('tell me everything about bread');
    s.deps.tick(20 * 60_000);
    expect((await s.say('continue')).speech.startsWith('This is one sentence')).toBe(true);
    expect(s.deps.brainCalls).toHaveLength(1);
    s.deps.tick(31 * 60_000);
    const later = await s.say('continue');
    expect(later.speech).toBe('A fresh answer.');
    expect(s.deps.brainCalls[1]!.text).toBe('Continue');
    expect((await s.deps.store.latestConversation())?.pending).toBeUndefined();
  });

  it('keeps the offer standing over a turn that only asked for a repeat, help or the status', async () => {
    const asides: Array<(s: ReturnType<typeof session>) => Promise<unknown>> = [
      (s) => s.say('repeat'),
      (s) => s.intent('AMAZON.RepeatIntent'),
      (s) => s.say('what was that'),
      (s) => s.intent('AMAZON.FallbackIntent'),
      (s) => s.intent('ChatIntent', { query: '' }),
      (s) => s.say('help'),
      (s) => s.say('status'),
    ];
    for (const [i, aside] of asides.entries()) {
      for (const word of ['yes', 'okay']) {
        const s = session(brainSaying(longAnswer));
        await s.say('tell me everything about bread');
        await aside(s);
        const next = await s.say(word);
        expect(next.speech.startsWith('This is one sentence of a long answer'), `${i} ${word}`).toBe(true);
        expect(s.deps.brainCalls, `${i} ${word}`).toHaveLength(1);
      }
    }
  });

  it('keeps the offer to read more messages over a repeat', async () => {
    const s = session();
    const long = 'This sentence is here to make the message long. '.repeat(28);
    for (let i = 0; i < 4; i += 1) await s.deps.store.addMessage({ text: `Number ${i + 1}. ${long}`, from: 'Claude' });
    await s.open();
    await s.say('repeat');
    expect((await s.say('yes')).speech).toMatch(/^Message from Claude, just now\. Number 4\./);
    expect(s.deps.brainCalls).toHaveLength(0);
  });

  it('takes "later" and "not now" after an offer as no, and keeps what was offered', async () => {
    for (const words of ['later', 'not now', 'maybe later', 'skip', 'pass']) {
      const s = session(brainSaying(longAnswer));
      await s.say('tell me everything about bread');
      const declined = await s.say(words);
      expect(declined.speech, words).toBe('Okay.');
      expect(declined.ended, words).toBe(false);
      expect(s.deps.brainCalls, words).toHaveLength(1);
      const next = await s.say('continue');
      expect(next.speech.startsWith('This is one sentence of a long answer'), words).toBe(true);
      expect(s.deps.brainCalls, words).toHaveLength(1);
    }
    // The messages stay waiting too.
    const s = session();
    const long = 'This sentence is here to make the message long. '.repeat(28);
    for (let i = 0; i < 4; i += 1) await s.deps.store.addMessage({ text: `Number ${i + 1}. ${long}`, from: 'Claude' });
    await s.open();
    expect((await s.say('not now')).speech).toBe('Okay.');
    expect(s.deps.brainCalls).toHaveLength(0);
    expect((await s.say('read my messages')).speech).toMatch(/^Message from Claude, just now\. Number 4\./);
  });

  it('does not invite "continue" when repeating a part whose rest is no longer kept', async () => {
    const s = session(brainSaying(longAnswer, 'A fresh answer.'));
    const first = await s.say('tell me everything about bread');
    expect(first.speech.endsWith('Say continue for more.')).toBe(true);
    s.deps.tick(31 * 60_000);
    const again = await s.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(again.speech.startsWith('This is one sentence of a long answer')).toBe(true);
    expect(again.speech).not.toMatch(/Say continue/);
    expect(again.attributes.offer).toBeUndefined();
    // While it is kept, the repeat offers it again and "yes" takes it up.
    const fresh = session(brainSaying(longAnswer));
    await fresh.say('tell me everything about bread');
    fresh.deps.tick(5 * 60_000);
    const repeated = await fresh.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(repeated.speech.endsWith('Say continue for more.')).toBe(true);
    expect(repeated.attributes.offer).toBe('continue');
    expect((await fresh.say('yes')).speech.startsWith('This is one sentence of a long answer')).toBe(true);
    expect(fresh.deps.brainCalls).toHaveLength(1);
  });

  it('does not invite "continue" on a repeat when the last words carried the hint about waiting messages', async () => {
    const hint = 'By the way, you have a message waiting. Say read my messages.';
    const s = session(brainSaying(longAnswer));
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const first = await s.intent('LeadTellMeIntent', { query: 'everything about bread' }, { attributes: {}, newSession: true });
    expect(first.speech.endsWith(`Say continue for more. ${hint}`)).toBe(true);
    expect(first.attributes.offer).toBe('continue');
    // Asked again in the same session, it is said as it was: once, with the hint, and "continue" still means the answer.
    const same = await s.say('what was that');
    expect(same.speech).toBe(first.speech);
    expect(same.attributes.offer).toBe('continue');
    // On a later one-shot request the hint is worked out afresh, and "continue" goes on with the answer, not the messages.
    s.deps.tick(5 * 60_000);
    const soon = await s.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(soon.speech).toBe(first.speech);
    expect(soon.attributes.offer).toBe('continue');
    expect((await s.say('continue')).speech.startsWith('This is one sentence of a long answer')).toBe(true);
    expect(s.deps.brainCalls).toHaveLength(1);
    // Half an hour later the rest is gone, and the repeat no longer promises it.
    const late = session(brainSaying(longAnswer));
    await late.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    await late.intent('LeadTellMeIntent', { query: 'everything about bread' }, { attributes: {}, newSession: true });
    late.deps.tick(31 * 60_000);
    const repeated = await late.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(repeated.speech.startsWith('This is one sentence of a long answer')).toBe(true);
    expect(repeated.speech).not.toMatch(/Say continue/);
    expect(repeated.speech.match(/By the way/g)).toHaveLength(1);
    // With no more of the answer to offer, the message that waits is what "yes" now means.
    expect(repeated.attributes.offer).toBe('read');
    expect((await late.say('yes')).speech).toMatch(/^Message from Claude Code/);
  });

  it('repeats the hint about waiting messages with a short answer, and "yes" still reads them', async () => {
    const s = session();
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const first = await s.intent('LeadWhatIntent', { query: 'is two plus two' }, { attributes: {}, newSession: true });
    expect(first.speech).toBe('You said: What is two plus two By the way, you have a message waiting. Say read my messages.');
    const again = await s.say('what was that');
    expect(again.speech).toBe(first.speech);
    expect((await s.say('yes')).speech).toMatch(/^Message from Claude Code/);

    // Turned down first and then asked for again, the hint is an offer once more.
    const later = session();
    await later.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    await later.intent('LeadWhatIntent', { query: 'is two plus two' }, { attributes: {}, newSession: true });
    expect((await later.say('not now')).attributes.offer).toBeUndefined();
    const repeated = await later.say('what was that');
    expect(repeated.speech).toBe(first.speech);
    expect(repeated.attributes.offer).toBe('read');
    expect((await later.say('yes')).speech).toMatch(/^Message from Claude Code/);

    // After a question from Claude, "yes" answers Claude, also when the hint was said again.
    const asking = session(brainSaying('Do you want the long version?', 'Here it is.'));
    await asking.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const asked = await asking.intent('LeadTellMeIntent', { query: 'about bread' }, { attributes: {}, newSession: true });
    const askedAgain = await asking.say('what was that');
    expect(askedAgain.speech).toBe(asked.speech);
    expect(askedAgain.attributes.offer).toBeUndefined();
    expect(askedAgain.attributes.asked).toBe(true);
    expect((await asking.say('yes')).speech).toBe('Here it is.');
  });

  it('puts a question from Claude back on the table when it is said again', async () => {
    // A status report in between offers the waiting message, and turning that down leaves nothing
    // open. Said again, Claude's question is what "yes" and "no" answer.
    const s = session(brainSaying('Sure. Do you want the long version?', 'Here it is.'));
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const first = await s.intent('LeadTellMeIntent', { query: 'about bread' }, { attributes: {}, newSession: true });
    expect(first.speech).toBe('Sure. Do you want the long version? By the way, you have a message waiting. Say read my messages.');
    expect(first.attributes).toEqual({ asked: true });
    expect((await s.say('status')).attributes).toEqual({ offer: 'read' });
    expect((await s.say('not now')).attributes).toEqual({});
    const again = await s.say('what was that');
    expect(again.speech).toBe(first.speech);
    expect(again.attributes).toEqual({ asked: true });
    expect((await s.say('yes')).speech).toBe('Here it is.');
    expect(s.deps.brainCalls.map((c) => c.text)).toEqual(['Tell me about bread', 'Yes']);

    // Straight after the status report too: the offer it made does not outlive the repeat, and
    // "no" is an answer for Claude, not a goodbye.
    const direct = session(brainSaying('Sure. Do you want the long version?', 'Fine, the short one it is.'));
    await direct.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    await direct.intent('LeadTellMeIntent', { query: 'about bread' }, { attributes: {}, newSession: true });
    await direct.say('status');
    expect((await direct.say('say that again')).attributes).toEqual({ asked: true });
    const no = await direct.say('no');
    expect(no.speech).toBe('Fine, the short one it is.');
    expect(no.ended).toBe(false);
    expect(direct.deps.brainCalls[1]!.text).toBe('No');
    // The message is still there for the asking.
    expect((await direct.say('read my messages')).speech).toMatch(/^Message from Claude Code/);
  });

  it('opens a question from Claude again on a later request, while Claude still knows it asked', async () => {
    // The session ran out before the answer came. "Alexa, ask Claude Bridge to say that again."
    const s = session(brainSaying('Do you want the long version?', 'Okay, the short one.'));
    await s.say('tell me about bread');
    const again = await s.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(again.speech).toBe('Do you want the long version?');
    expect(again.attributes).toEqual({ asked: true });
    const no = await s.say('no');
    expect(no.speech).toBe('Okay, the short one.');
    expect(no.ended).toBe(false);

    // With a message waiting, the fresh hint is no offer: "yes" answers Claude.
    const hinted = session(brainSaying('Do you want the long version?', 'Here it is.'));
    await hinted.say('tell me about bread');
    await hinted.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const repeated = await hinted.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(repeated.speech).toBe('Do you want the long version? By the way, you have a message waiting. Say read my messages.');
    expect(repeated.attributes).toEqual({ asked: true });
    expect((await hinted.say('yes')).speech).toBe('Here it is.');

    // Hours later Claude no longer has the question, so "no" is a goodbye again.
    const stale = session(brainSaying('Do you want the long version?'));
    await stale.say('tell me about bread');
    stale.deps.tick(5 * 60 * 60 * 1000);
    const late = await stale.intent('AMAZON.RepeatIntent', {}, { attributes: {}, newSession: true });
    expect(late.speech).toBe('Do you want the long version?');
    expect(late.attributes).toEqual({});
    expect((await stale.say('no')).ended).toBe(true);
    expect(stale.deps.brainCalls).toHaveLength(1);
  });

  it('keeps a question of its own apart from one Claude asked when it says it again', async () => {
    // "What would you like to talk about?" is the bridge speaking: the hint behind it is the offer.
    const s = session();
    await s.say('what is two plus two');
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const fresh = await s.say('start over', { attributes: {}, newSession: true });
    expect(fresh.speech).toBe('Okay, fresh start. What would you like to talk about? By the way, you have a message waiting. Say read my messages.');
    expect(fresh.attributes).toEqual({ offer: 'read' });
    expect((await s.say('not now')).attributes).toEqual({});
    const again = await s.say('what was that');
    expect(again.speech).toBe(fresh.speech);
    expect(again.attributes).toEqual({ offer: 'read' });
    expect((await s.say('yes')).speech).toMatch(/^Message from Claude Code/);

    // And once Claude's question has been followed by something else, a repeat does not bring it back.
    const moved = session(brainSaying('Do you want the long version?', 'Bread is baked dough.'));
    await moved.say('tell me about bread');
    await moved.say('just the short version');
    const repeated = await moved.say('what was that');
    expect(repeated.speech).toBe('Bread is baked dough.');
    expect(repeated.attributes).toEqual({});
    expect((await moved.say('no')).ended).toBe(true);
  });

  it('offers the waiting messages, not the lost answer, when a repeat can only say the hint', async () => {
    const never = new Promise<VoiceOutcome>(() => undefined);
    const s = session({ brain: { reply: async () => ({ spoken: '', complete: false, rest: never }) } });
    await s.deps.store.addMessage({ text: 'Tests are green.', from: 'Claude Code' });
    const first = await s.send(intent('LeadTellMeIntent', { query: 'everything about bread' }, { attributes: {}, newSession: true }), { settle: false });
    expect(first.speech).toBe("I'm still working on that. Say continue in a moment. By the way, you have a message waiting. Say read my messages.");
    expect(first.attributes.offer).toBe('continue');
    // The answer never arrives. A minute later the repeat has only the hint left to offer.
    s.deps.tick(60_000);
    const repeated = await s.send(intent('AMAZON.RepeatIntent', {}, { attributes: first.attributes }), { settle: false });
    expect(repeated.speech).toBe('Sorry, I no longer have that answer. Please ask again. By the way, you have a message waiting. Say read my messages.');
    expect(repeated.attributes.offer).toBe('read');
    const yes = await s.send(say('yes', { attributes: repeated.attributes }), { settle: false });
    expect(yes.speech).toMatch(/^Message from Claude Code/);
  });

  it('does not say "still working" again once that answer is gone', async () => {
    const never = new Promise<VoiceOutcome>(() => undefined);
    const s = session({ brain: { reply: async () => ({ spoken: '', complete: false, rest: never }) } });
    const first = await s.send(say('tell me everything about bread'), { settle: false });
    expect(first.speech).toBe("I'm still working on that. Say continue in a moment.");
    // While it is being written, a repeat says the same and "continue" is still offered.
    const during = await s.send(intent('AMAZON.RepeatIntent'), { settle: false });
    expect(during.speech).toBe(first.speech);
    expect(during.attributes.offer).toBe('continue');
    // The answer never arrives (the platform stopped the work). Later the repeat does not promise it.
    s.deps.tick(31 * 60_000);
    const later = await s.send(intent('AMAZON.RepeatIntent', {}, { newSession: true }), { settle: false });
    expect(later.speech).toBe('Sorry, I no longer have that answer. Please ask again.');
    expect(later.attributes.offer).toBeUndefined();
  });

  it('plays the newest messages again and promises no more than it can play', async () => {
    const s = session();
    const long = 'This sentence is here to make the message long. '.repeat(30).trim();
    for (let i = 0; i < 3; i += 1) await s.deps.store.addMessage({ text: `Number ${i + 1}. ${long}`.slice(0, 1490), from: 'Claude' });
    await s.open();
    await s.say('read my messages');
    const again = await s.say('read my messages again');
    expect(again.speech).toMatch(/^Here are your last 2 messages again\./);
    expect(again.speech).toContain('Number 2.');
    expect(again.speech).toContain('Number 3.');
    expect(again.speech).not.toContain('Number 1.');
    expect(again.speech).not.toMatch(/Say read my messages/);
    expect(again.attributes.offer).toBeUndefined();
  });

  it('reads the next messages on "yes", "continue" or "next" after saying there are more', async () => {
    for (const reply of [
      (s: ReturnType<typeof session>) => s.intent('AMAZON.YesIntent'),
      (s: ReturnType<typeof session>) => s.say('yes'),
      (s: ReturnType<typeof session>) => s.say('continue'),
      (s: ReturnType<typeof session>) => s.say('next'),
      (s: ReturnType<typeof session>) => s.intent('ContinueIntent'),
    ]) {
      const s = session();
      const long = 'This sentence is here to make the message long. '.repeat(28);
      for (let i = 0; i < 4; i += 1) await s.deps.store.addMessage({ text: `Number ${i + 1}. ${long}`, from: 'Claude' });
      const first = await s.open();
      expect(first.speech).toMatch(/Say read my messages to hear (it|them)\.$/);
      expect(first.attributes.offer).toBe('read');
      const next = await reply(s);
      expect(next.speech).toMatch(/^Message from Claude, just now\. Number 4\./);
      expect(next.speech).toMatch(/That is everything\. What would you like to ask\?$/);
      expect(s.deps.brainCalls).toHaveLength(0);
    }
  });

  it('reads the messages on "yes" after the one-shot hint, unless Claude had just asked something', async () => {
    const s = session();
    await s.deps.store.addMessage({ text: 'One.', from: 'Claude' });
    const oneShot = await s.intent('LeadWhatIntent', { query: 'is two plus two' }, { newSession: true });
    expect(oneShot.speech).toBe('You said: What is two plus two By the way, you have a message waiting. Say read my messages.');
    expect(oneShot.attributes.offer).toBe('read');
    expect((await s.say('yes')).speech).toBe('Message from Claude, just now. One. That is everything. What would you like to ask?');

    const asking = session(brainSaying('Do you want the long version?', 'Here it is.'));
    await asking.deps.store.addMessage({ text: 'One.', from: 'Claude' });
    const asked = await asking.intent('LeadTellMeIntent', { query: 'about bread' }, { newSession: true });
    expect(asked.speech).toBe('Do you want the long version? By the way, you have a message waiting. Say read my messages.');
    expect(asked.attributes.offer).toBeUndefined();
    expect((await asking.say('yes')).speech).toBe('Here it is.');
    expect(asking.deps.brainCalls[1]!.text).toBe('Yes');
    expect(await asking.deps.store.listMessages({ undeliveredOnly: true })).toHaveLength(1);
  });

  it('offers the messages after a status report, without repeating the count as a hint', async () => {
    const s = session();
    await s.deps.store.addMessage({ text: 'One.', from: 'Claude' });
    const status = await s.intent('StatusIntent', {}, { newSession: true });
    expect(status.speech).toBe(
      "Claude Bridge is connected, and I'm using Claude Opus 5.6. 1 message waiting for you, and 0 notes your Claudes have not picked up yet.",
    );
    expect(status.attributes.offer).toBe('read');
    expect((await s.say('yes')).speech).toMatch(/^Message from Claude, just now\. One\./);
  });
});

describe('answering in one breath', () => {
  const withQuestion = async () => {
    const s = session();
    const q = await s.deps.store.addMessage({ text: 'Should I merge the pull request?', from: 'Claude Code', kind: 'question' });
    return { s, q };
  };

  it('takes "my answer is ..." as the answer to the one open question, and says which', async () => {
    for (const send of [
      (s: ReturnType<typeof session>) => s.intent('AnswerIntent', { answer: 'yes go ahead' }, { newSession: true }),
      (s: ReturnType<typeof session>) => s.say('my answer is yes go ahead', { newSession: true }),
    ]) {
      const { s, q } = await withQuestion();
      const answered = await send(s);
      expect(answered.speech).toBe("Thanks. I'll pass that on to Claude Code, as your answer to: Should I merge the pull request? Anything else?");
      expect(answered.attributes.awaiting).toBeUndefined();
      expect((await s.deps.store.getMessage(q.id))?.answer).toBe('Yes go ahead');
      expect(s.deps.brainCalls).toHaveLength(0);
    }
  });

  it('asks first when several questions are open, or when the one-shot is "skip"', async () => {
    const { s, q } = await withQuestion();
    await s.deps.store.addMessage({ text: 'Which region?', from: 'Cowork', kind: 'question' });
    const several = await s.intent('AnswerIntent', { answer: 'yes' }, { newSession: true });
    expect(several.speech).toBe('You have 2 questions waiting. Claude Code has a question for you. Should I merge the pull request?');
    expect(several.attributes.awaiting).toEqual({ kind: 'answer', id: q.id });
    expect((await s.deps.store.getMessage(q.id))?.answer).toBeUndefined();

    const one = await withQuestion();
    const skip = await one.s.intent('SkipIntent', {}, { newSession: true });
    expect(skip.speech).toBe('Claude Code has a question for you. Should I merge the pull request?');
    expect(skip.attributes.awaiting).toEqual({ kind: 'answer', id: one.q.id });
    expect((await one.s.say('skip')).speech).toBe("Okay, I'll leave that one. Anything else?");
  });

  it('is simply said to Claude when no question is open, or after the session has moved on', async () => {
    const s = session();
    expect((await s.intent('AnswerIntent', { answer: 'forty two' }, { newSession: true })).speech).toBe('You said: Forty two');
    const { s: mid, q } = await withQuestion();
    // Not a new session: the words go to Claude, and the question keeps waiting to be asked.
    expect((await mid.say('my answer is forty two')).speech).toBe('You said: My answer is forty two');
    expect((await mid.deps.store.getMessage(q.id))?.answer).toBeUndefined();
  });

  it('re-asks the question instead of passing "what was the question" on as the answer', async () => {
    for (const words of ['what was the question', 'sorry', 'can you repeat that', 'ask me again', 'i did not catch that']) {
      const { s, q } = await withQuestion();
      await s.open();
      const again = await s.say(words);
      expect(again.speech, words).toBe('Claude Code has a question for you. Should I merge the pull request?');
      expect(again.attributes.awaiting, words).toEqual({ kind: 'answer', id: q.id });
      expect((await s.deps.store.getMessage(q.id))?.answer, words).toBeUndefined();
    }
  });

  it('leaves questions that have gone stale out of the status report and the hint', async () => {
    const { s } = await withQuestion();
    s.deps.tick(25 * 60 * 60 * 1000);
    const status = await s.intent('StatusIntent', {}, { newSession: true });
    expect(status.speech).toMatch(/0 messages waiting for you/);
    expect(status.attributes.offer).toBeUndefined();
    expect((await s.intent('LeadWhatIntent', { query: 'is two plus two' }, { newSession: true })).speech).toBe('You said: What is two plus two');
  });
});

describe('a note said in two parts', () => {
  it('asks again on "repeat", "help" or a turn it did not catch, and keeps who the note is for', async () => {
    const s = session();
    const asked = await s.say('leave a note for cowork');
    expect(asked.speech).toBe('What should the note say?');
    expect(asked.attributes.awaiting).toEqual({ kind: 'note', label: 'For Cowork: ' });
    for (const [turn, speech] of [
      [() => s.intent('AMAZON.RepeatIntent'), 'What should the note say?'],
      [() => s.say('what'), 'What should the note say?'],
      [() => s.say('repeat that'), 'What should the note say?'],
      [() => s.intent('AMAZON.HelpIntent'), 'Say what the note should say and I will pass it on, or say stop to leave it.'],
      [() => s.say('help'), 'Say what the note should say and I will pass it on, or say stop to leave it.'],
      [() => s.intent('AMAZON.FallbackIntent'), "Sorry, I didn't catch that. What should the note say?"],
      [() => s.intent('ChatIntent', {}), "Sorry, I didn't catch that. What should the note say?"],
    ] as const) {
      const again = await turn();
      expect(again.speech).toBe(speech);
      expect(again.attributes.awaiting).toEqual({ kind: 'note', label: 'For Cowork: ' });
    }
    expect(await s.deps.store.countUnreadNotes()).toBe(0);
    expect((await s.say('draft the summary')).speech).toBe('Noted. Your Claudes will see it.');
    expect((await s.deps.store.takeNotes({ peek: true })).map((n) => n.text)).toEqual(['For Cowork: Draft the summary']);
  });

  it('keeps the label through a status report, and lets the note name someone else after all', async () => {
    const s = session();
    await s.say('i have a note for claude code');
    const status = await s.intent('StatusIntent');
    expect(status.speech).toMatch(/^Claude Bridge is connected.* What should the note say\?$/);
    expect(status.attributes.awaiting).toEqual({ kind: 'note', label: 'For Claude Code: ' });
    await s.say('take a note bump the version');
    await s.intent('NoteForCodeIntent', { note: 'please' });
    await s.say('tell cowork to draft the summary');
    await s.say('make a note');
    await s.intent('NoteForCoworkIntent', { note: 'book the room' });
    expect((await s.deps.store.takeNotes({ peek: true })).map((n) => n.text)).toEqual([
      'For Claude Code: Bump the version',
      'For Cowork: Draft the summary',
      'For Cowork: Book the room',
    ]);
  });

  it('is dropped on "skip" or "never mind" without ending the conversation', async () => {
    const s = session();
    await s.say('take a note');
    const skipped = await s.intent('SkipIntent');
    expect(skipped.speech).toBe('Okay, no note taken.');
    expect(skipped.ended).toBe(false);
    expect(skipped.attributes.awaiting).toBeUndefined();
    await s.say('take a note');
    expect((await s.say('skip that')).speech).toBe('Okay, no note taken.');
    expect(await s.deps.store.countUnreadNotes()).toBe(0);
  });
});

describe('a note said in two parts, when the user is unsure', () => {
  it('explains what to do instead of noting "what should I say"', async () => {
    const s = session();
    await s.say('leave a note for cowork');
    for (const words of ['what should i say', 'what do i say now', 'What can I do?', 'okay what should i say', 'what should i say please']) {
      const helped = await s.say(words);
      expect(helped.speech, words).toBe('Say what the note should say and I will pass it on, or say stop to leave it.');
      expect(helped.attributes.awaiting, words).toEqual({ kind: 'note', label: 'For Cowork: ' });
    }
    expect(await s.deps.store.countUnreadNotes()).toBe(0);
    expect((await s.say('what should i say to the client on monday')).speech).toBe('Noted. Your Claudes will see it.');
    expect((await s.deps.store.takeNotes({ peek: true })).map((n) => n.text)).toEqual(['For Cowork: What should i say to the client on monday']);
  });
});

describe('words that are only sometimes commands', () => {
  it('takes "uh huh" as something said to Claude, and everyday phrases with a command word in them too', async () => {
    const s = session();
    for (const words of ['uh huh', 'what should i say', 'go back to normal', 'use a sonnet instead', 'you can say that again', 'just finished', 'can i start over']) {
      const heard = await s.say(words);
      expect(heard.speech, words).toBe(`You said: ${words.charAt(0).toUpperCase()}${words.slice(1)}`);
      expect(heard.ended, words).toBe(false);
    }
    expect((await s.deps.store.latestConversation())?.model).toBeUndefined();
    expect(s.deps.brainCalls).toHaveLength(7);
  });

  it('closes on the name the skill was given, also while a question waits', async () => {
    for (const words of ['close garage helper', 'Exit Garage Helper, please.', 'okay quit the garage helper', 'stop garage helper now']) {
      const s = session({ env: { SKILL_NAME: 'Garage Helper' } });
      const closed = await s.say(words);
      expect(closed.ended, words).toBe(true);
      expect(closed.speech, words).toBe('Okay.');
      expect(s.deps.brainCalls, words).toHaveLength(0);
    }
    const s = session({ env: { SKILL_NAME: 'Garage Helper' } });
    // Said about something else, the same words are for Claude.
    expect((await s.say('close the garage door')).ended).toBe(false);
    const q = await s.deps.store.addMessage({ text: 'Should I merge?', from: 'Claude Code', kind: 'question' });
    await s.open();
    const closed = await s.say('close garage helper');
    expect(closed.ended).toBe(true);
    expect(closed.speech).toBe("Okay. I have not answered Claude Code's question.");
    expect((await s.deps.store.getMessage(q.id))?.answer).toBeUndefined();
    // The name it has by default closes it as well.
    const plain = session();
    await plain.deps.store.addMessage({ text: 'Should I merge?', from: 'Claude Code', kind: 'question' });
    await plain.open();
    expect((await plain.say('close claude bridge')).ended).toBe(true);
  });

  it('passes "later" and "not now" to Claude when no question is waiting', async () => {
    const s = session();
    expect((await s.say('not now')).speech).toBe('You said: Not now');
    expect((await s.intent('SkipIntent')).speech).toBe('There is nothing to skip right now.');
    const mailbox = session({ brainAvailable: false });
    expect((await mailbox.say('not now')).speech).toBe('There is nothing to skip right now.');
  });

  it('says which models there are when it did not catch the name', async () => {
    const s = session();
    const which = "I didn't catch which model. You can say use Opus, use Sonnet, use Haiku or use Fable.";
    expect((await s.intent('SetModelIntent', { model: 'banana' })).speech).toBe(which);
    expect((await s.intent('SetModelIntent')).speech).toBe(which);
    expect((await s.deps.store.latestConversation())?.model).toBeUndefined();
    expect(s.deps.brainCalls).toHaveLength(0);
  });

  it('uses the name the skill was given', async () => {
    const s = session({ env: { SKILL_NAME: '  Jarvis <b>2</b> ' }, brainAvailable: false });
    expect((await s.open()).speech).toMatch(/^Jarvis b 2 b is on\./);
    const named = session({ env: { SKILL_NAME: 'Jarvis' } });
    expect((await named.say('status')).speech).toMatch(/^Jarvis is connected, and I'm using Claude Opus 5\.6\./);
    await named.deps.store.addMessage({ text: 'One.', from: 'Claude' });
    expect((await named.open()).response.response.card?.title).toBe('Jarvis');
  });
});

describe('the holding phrase', () => {
  const slowBrain = (ms: number) => ({
    brain: {
      reply: async (): Promise<VoiceReply> => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return complete('Done thinking.');
      },
    },
  });
  const recorder = () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  };

  it('is sent through Alexa when Claude is slow', async () => {
    const { calls, fetch } = recorder();
    const s = session({ ...slowBrain(120), fetch });
    const envelope = say('hard question');
    const { speech } = await s.send(envelope, { holdAfterMs: 20 });
    expect(speech).toBe('Done thinking.');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.amazonalexa.com/v1/directives');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer test-api-access-token');
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.header.requestId).toBe(envelope.request.requestId);
    expect(body.directive.type).toBe('VoicePlayer.Speak');
    expect(['One moment.', 'Let me think.', 'Give me a second.']).toContain(body.directive.speech);
  });

  it('is skipped when Claude is quick, and never sent anywhere but Amazon', async () => {
    const quick = recorder();
    await session({ ...slowBrain(5), fetch: quick.fetch }).send(say('easy question'), { holdAfterMs: 200 });
    expect(quick.calls).toHaveLength(0);

    const spoofed = recorder();
    const envelope = say('hard question') as { context: { System: { apiEndpoint: string } } };
    envelope.context.System.apiEndpoint = 'https://api.amazonalexa.com.evil.example';
    await session({ ...slowBrain(80), fetch: spoofed.fetch }).send(envelope, { holdAfterMs: 10 });
    expect(spoofed.calls).toHaveLength(0);
  });
});

export type { TestDeps };
