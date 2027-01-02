import { describe, expect, it } from 'vitest';
import { handlePairing, spokenDigits } from '../src/alexa/pairing';
import { BridgeStore, PAIRING } from '../src/store/bridge-store';
import { MemoryKV } from '../src/store/memory';
import { serialized } from '../src/store/serialized';
import { dashboardLists } from '../src/web/pages';
import { buildStatus, describeStatus } from '../src/web/status';
import { intent, launch, say, sessionEnded, speechOf, TEST_SKILL_ID } from './helpers/alexa-requests.mjs';
import { makeDeps, type TestDepsOptions } from './helpers/deps';

const OTHER_SKILL = 'amzn1.ask.skill.someone-elses-skill';
const HOUR = 60 * 60 * 1000;

/** A six-digit code that is certainly not the right one. */
const wrongCode = (right: string) => (right === '111111' ? '222222' : '111111');
const spaced = (code: string) => code.split('').join(' ');

function makeStore() {
  let clock = 1_000_000;
  const store = serialized(new BridgeStore(new MemoryKV(), () => clock));
  return { store, tick: (ms: number) => (clock += ms) };
}

describe('the pairing code', () => {
  it('is six digits without a zero and stays the same until it is used', async () => {
    const { store } = makeStore();
    const { code, lockedUntil } = await store.pairingCode();
    expect(code).toMatch(/^[1-9]{6}$/);
    expect(lockedUntil).toBeUndefined();
    expect((await store.pairingCode()).code).toBe(code);
    const seen = new Set<string>();
    for (let i = 0; i < 40; i += 1) seen.add((await makeStore().store.pairingCode()).code);
    expect(seen.size).toBeGreaterThan(35);
    for (const one of seen) expect(one).toMatch(/^[1-9]{6}$/);
  });

  it('pairs the skill that says it, and no other skill afterwards', async () => {
    const { store } = makeStore();
    const { code } = await store.pairingCode();
    expect(await store.tryPair(TEST_SKILL_ID, wrongCode(code))).toBe('wrong');
    expect((await store.getMeta()).skillId).toBeUndefined();
    expect(await store.tryPair('', code)).toBe('wrong');
    expect(await store.tryPair(TEST_SKILL_ID, code)).toBe('paired');
    const meta = await store.getMeta();
    expect(meta.skillId).toBe(TEST_SKILL_ID);
    expect(meta.pairCode).toBeUndefined();
    expect(meta.pairFails).toBeUndefined();
    // Once paired, the code is spent: it cannot hand the bridge to a second skill.
    expect(await store.tryPair(OTHER_SKILL, code)).toBe('wrong');
    expect(await store.tryPair(TEST_SKILL_ID, 'anything')).toBe('paired');
    expect((await store.getMeta()).skillId).toBe(TEST_SKILL_ID);
  });

  it('pauses after ten wrong codes in an hour and issues a new code', async () => {
    const { store, tick } = makeStore();
    const { code } = await store.pairingCode();
    const wrong = wrongCode(code);
    for (let i = 0; i < PAIRING.maxFails - 1; i += 1) expect(await store.tryPair(OTHER_SKILL, wrong)).toBe('wrong');
    expect((await store.pairingCode()).code).toBe(code);
    expect(await store.tryPair(OTHER_SKILL, wrong)).toBe('locked');
    const paused = await store.pairingCode();
    expect(paused.code).not.toBe(code);
    expect(paused.code).toMatch(/^[1-9]{6}$/);
    expect(paused.lockedUntil).toBeGreaterThan(1_000_000);
    // While paused nothing pairs: not the old code, not the new one.
    expect(await store.tryPair(TEST_SKILL_ID, code)).toBe('locked');
    expect(await store.tryPair(TEST_SKILL_ID, paused.code)).toBe('locked');
    tick(PAIRING.lockMs + 1);
    expect((await store.pairingCode()).lockedUntil).toBeUndefined();
    expect(await store.tryPair(TEST_SKILL_ID, code)).toBe('wrong');
    expect(await store.tryPair(TEST_SKILL_ID, paused.code)).toBe('paired');
  });

  it('forgives wrong codes that are more than an hour apart', async () => {
    const { store, tick } = makeStore();
    const { code } = await store.pairingCode();
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < PAIRING.maxFails - 1; i += 1) expect(await store.tryPair(OTHER_SKILL, wrongCode(code))).toBe('wrong');
      tick(PAIRING.windowMs + 1);
    }
    expect(await store.tryPair(TEST_SKILL_ID, code)).toBe('paired');
  });

  it('forgetting the skill gives a new code and lifts a pause', async () => {
    const { store } = makeStore();
    const first = await store.pairingCode();
    await store.tryPair(TEST_SKILL_ID, first.code);
    await store.patchMeta({ ownerUserId: 'amzn1.ask.account.OWNER' });
    const second = await store.unpair();
    expect(second.code).toMatch(/^[1-9]{6}$/);
    const meta = await store.getMeta();
    expect(meta.skillId).toBeUndefined();
    expect(meta.ownerUserId).toBeUndefined();
    for (let i = 0; i < PAIRING.maxFails; i += 1) await store.tryPair(OTHER_SKILL, wrongCode(second.code));
    expect((await store.pairingCode()).lockedUntil).toBeDefined();
    const third = await store.unpair();
    expect(third.lockedUntil).toBeUndefined();
    expect(await store.tryPair(TEST_SKILL_ID, third.code)).toBe('paired');
  });

  it('a new code clears the problems from before it, but not one with the requests themselves', async () => {
    const problems = [`Alexa skill ${OTHER_SKILL} said a wrong pairing code.`, `Pairing was paused after too many wrong codes (last from Alexa skill ${OTHER_SKILL}).`, `Refused Alexa skill ${OTHER_SKILL}: this bridge is paired with a different skill.`];
    for (const [problem, kept] of [...problems.map((problem) => [problem, false] as const), ['Refused a request to /alexa: the certificate chain is broken.', true] as const]) {
      const { store } = makeStore();
      await store.recordError('alexa-check', problem);
      await store.unpair();
      expect((await store.getMeta()).lastError !== undefined, problem).toBe(kept);
    }
  });

  it('once paired, a code of its own that was misheard is no longer a problem, but another skill guessing still is', async () => {
    for (const [who, where, kept] of [[TEST_SKILL_ID, 'alexa-check', false], [OTHER_SKILL, 'alexa-check', true], [TEST_SKILL_ID, 'claude', true]] as const) {
      const { store } = makeStore();
      await store.recordError(where, `Alexa skill ${who} said a wrong pairing code.`);
      await store.tryPair(TEST_SKILL_ID, (await store.pairingCode()).code);
      expect((await store.getMeta()).lastError !== undefined, `${who} ${where}`).toBe(kept);
    }
  });
});

describe('hearing a code', () => {
  it.each([
    ['471902', '471902'],
    ['4 7 1 9 0 2', '471902'],
    ['471 902', '471902'],
    ['four seven one nine oh two', '471902'],
    ['Four, seven, one. Nine, zero, two!', '471902'],
    ['forty seven nineteen zero two', '471902'],
    ['double four triple seven one', '447771'],
    ['double 4 triple 7 1', '447771'],
    ['the code is 1 2 3 4 5 6', '123456'],
    ["it's one two three and then four five six please", '123456'],
    ['my pairing code is 123 456', '123456'],
    ['for to won ate tree niner', '421839'],
    ['okay 4 7 1 9 0 2', '471902'],
    ['um yes it is four seven one nine oh two', '471902'],
    ['alexa the code is 471902', '471902'],
    ['twenty five', '25'],
    ['seven', '7'],
  ])('"%s" is %s', (said, digits) => expect(spokenDigits(said)).toBe(digits));

  it.each(['', 'code', 'okay', 'yes', "what's the weather", 'read my messages', 'four score and seven years ago', 'double', 'one two three go', 'stop'])(
    '"%s" is not a code',
    (said) => expect(spokenDigits(said)).toBeNull(),
  );
});

describe('a skill that is not paired', () => {
  function unpaired(options: TestDepsOptions = {}) {
    const deps = makeDeps(options);
    const notes: string[] = [];
    const send = async (envelope: object, skillId = TEST_SKILL_ID) => {
      const response = await handlePairing(deps, envelope as never, skillId, (reason) => notes.push(reason));
      await deps.settle();
      return { response, speech: speechOf(response), ended: response.response.shouldEndSession === true };
    };
    return { deps, notes, send, code: async () => (await deps.store.pairingCode()).code };
  }
  const NOT_PAIRED = 'This skill is not paired with your Claude bridge yet. Open your bridge dashboard, then say the six digit pairing code it shows.';
  const PAUSED = 'Too many wrong codes were tried, so pairing is paused for a while. To go on right away, open your bridge dashboard and select New code.';

  it('is asked for the code and told nothing else', async () => {
    const s = unpaired();
    await s.deps.store.addMessage({ text: 'The secret launch date is Friday.', from: 'Claude Code' });
    await s.deps.store.addMessage({ text: 'Ship it?', from: 'Claude Code', kind: 'question' });
    const opened = await s.send(launch());
    expect(opened.speech).toBe(NOT_PAIRED);
    expect(opened.ended).toBe(false);
    expect(opened.response.response.directives?.[0]).toMatchObject({ type: 'Dialog.ElicitSlot', slotToElicit: 'query' });
    expect(opened.response.response.reprompt?.outputSpeech.ssml).toContain('Say the six digit pairing code');

    for (const envelope of [
      say('read my messages'),
      say('what is the capital of france'),
      say('take a note the door code is one two three four'),
      intent('ReadMessagesIntent'),
      intent('NoteIntent', { note: 'remember this' }),
      intent('AMAZON.HelpIntent'),
      intent('AMAZON.YesIntent'),
      intent('LeadWhatIntent', { query: 'is in my messages' }),
    ]) {
      expect((await s.send(envelope)).speech).toBe(NOT_PAIRED);
    }
    expect(s.deps.brainCalls).toHaveLength(0);
    expect(await s.deps.store.listMessages({ undeliveredOnly: true })).toHaveLength(2);
    expect(await s.deps.store.countUnreadNotes()).toBe(0);
    expect(await s.deps.store.latestConversation()).toBeNull();
    const meta = await s.deps.store.getMeta();
    expect(meta.skillId).toBeUndefined();
    expect(meta.ownerUserId).toBeUndefined();
    // The dashboard can show that a skill reached the bridge.
    expect(meta.lastAlexaRequest).toBe('Asked for the pairing code');
    expect(meta.lastAlexaAt).toBeDefined();
  });

  it('pairs when the code is said, in digits or in words', async () => {
    for (const how of [(c: string) => c, spaced, (c: string) => `the code is ${spaced(c)}`]) {
      const s = unpaired();
      const paired = await s.send(say(how(await s.code())));
      expect(paired.speech).toBe('Paired. This Echo is now connected to your Claude bridge. Ask me anything, or say read my messages.');
      expect(paired.ended).toBe(false);
      expect(await s.deps.store.getMeta()).toMatchObject({
        skillId: TEST_SKILL_ID,
        ownerUserId: 'amzn1.ask.account.TESTUSER',
        apiEndpoint: 'https://api.amazonalexa.com',
        locale: 'en-US',
        lastAlexaRequest: 'Paired by code',
      });
      expect(s.notes).toEqual([]);
    }
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const s = unpaired({ brainAvailable: false });
    const code = await s.code();
    const paired = await s.send(say(code.split('').map((d) => words[Number(d)]).join(' ')));
    expect(paired.speech).toBe(
      'Paired. This Echo is now connected to your Claude bridge. Say read my messages to hear what your Claudes left for you, or say take a note to leave them something.',
    );
  });

  it('says what went wrong with a code that is too short or does not match', async () => {
    const s = unpaired();
    const code = await s.code();
    expect((await s.send(say('1 2 3'))).speech).toBe('I heard 3 digits, and the pairing code has six. Say them one at a time.');
    expect((await s.send(say('seven'))).speech).toBe('I heard 1 digit, and the pairing code has six. Say them one at a time.');
    expect((await s.send(say(`${code}1`))).speech).toBe('I heard 7 digits, and the pairing code has six. Say them one at a time.');
    expect(s.notes).toEqual([]);
    const wrong = await s.send(say(wrongCode(code)));
    expect(wrong.speech).toBe('That code does not match. Check your bridge dashboard and say the six digits again.');
    expect(wrong.ended).toBe(false);
    expect(s.notes).toEqual([`Alexa skill ${TEST_SKILL_ID} said a wrong pairing code.`]);
    expect((await s.deps.store.getMeta()).skillId).toBeUndefined();
    // A miscounted code does not use up an attempt; the right code still works afterwards.
    expect((await s.send(say(code))).speech).toMatch(/^Paired\./);
  });

  it('stops listening to codes after too many wrong ones', async () => {
    const s = unpaired();
    const code = await s.code();
    let last = await s.send(say(wrongCode(code)), OTHER_SKILL);
    for (let i = 1; i < PAIRING.maxFails; i += 1) last = await s.send(say(wrongCode(code)), OTHER_SKILL);
    expect(last.speech).toBe(PAUSED);
    expect(last.ended).toBe(true);
    expect(s.notes[s.notes.length - 1]).toMatch(/^Pairing was paused after too many wrong codes \(last from Alexa skill amzn1\.ask\.skill\.someone-elses-skill\)/);
    // The owner hears why, and the right code does not work until the pause is over or a new code is made.
    expect((await s.send(launch())).speech).toBe(PAUSED);
    expect((await s.send(say(code))).speech).toBe(PAUSED);
    // A miscounted code gets the same answer, not advice to say the digits again.
    expect((await s.send(say('1 2 3'))).speech).toBe(PAUSED);
    expect((await s.send(say('1 2 3'))).ended).toBe(true);
    expect((await s.send(say(await s.code()))).speech).toBe(PAUSED);
    expect((await s.deps.store.getMeta()).skillId).toBeUndefined();
    const fresh = await s.deps.store.unpair();
    expect((await s.send(say(fresh.code))).speech).toMatch(/^Paired\./);
  });

  it('can be left with "stop", and ends quietly when the session does', async () => {
    const s = unpaired();
    for (const envelope of [intent('AMAZON.StopIntent'), intent('AMAZON.CancelIntent'), intent('AMAZON.NoIntent'), say('stop'), say('never mind'), say('no thanks')]) {
      const stopped = await s.send(envelope);
      expect(stopped.speech).toBe('Okay.');
      expect(stopped.ended).toBe(true);
      expect(stopped.response.response.directives).toBeUndefined();
    }
    expect((await s.send(sessionEnded())).response).toEqual({ version: '1.0', response: {} });
  });
});

describe('what the owner sees while pairing', () => {
  it('shows the code on the dashboard only', async () => {
    const deps = makeDeps();
    const dashboard = await buildStatus(deps, { pairingCode: true });
    const code = dashboard.pairing?.code ?? '';
    expect(code).toMatch(/^[1-9]{6}$/);
    const html = dashboardLists(dashboard);
    expect(html).toContain('Pair your Echo');
    expect(html).toContain(`${code.slice(0, 3)} ${code.slice(3)}`);
    expect(html).toContain('Echo not paired yet');
    expect(html).toContain('No Alexa skill has been asked for the code yet.');
    expect(html.indexOf('Pair your Echo')).toBeLessThan(html.indexOf('Claude → Echo'));

    // The JSON status and the connector's status tool never carry it.
    const api = await buildStatus(deps);
    expect(api.pairing).toEqual({});
    expect(JSON.stringify(api)).not.toContain(code);
    expect(describeStatus(api)).toMatch(/^Echo: not paired yet\. The user pairs it by saying "Alexa, open Claude Bridge" and then the six-digit code shown on their bridge dashboard\./);
    expect(describeStatus(api)).not.toContain(code);
  });

  it('shows that a skill called, a pause, and the paired skill', async () => {
    const deps = makeDeps();
    await handlePairing(deps, launch() as never, TEST_SKILL_ID);
    await deps.settle();
    deps.tick(3 * 60_000);
    expect(dashboardLists(await buildStatus(deps, { pairingCode: true }))).toContain('An Alexa skill called this bridge 3 minutes ago and was asked for the code.');

    const { code } = await deps.store.pairingCode();
    for (let i = 0; i < PAIRING.maxFails; i += 1) await deps.store.tryPair(OTHER_SKILL, wrongCode(code));
    const paused = await buildStatus(deps, { pairingCode: true });
    const pausedHtml = dashboardLists(paused);
    expect(pausedHtml).toContain('Pairing is paused');
    expect(pausedHtml).toContain('for about 60 more minutes');
    expect(pausedHtml).toContain('data-action="new-code"');
    expect(pausedHtml).not.toContain(paused.pairing?.code ?? 'no code');
    expect((await buildStatus(deps)).pairing).toEqual({ lockedUntil: paused.pairing?.lockedUntil });
    expect(describeStatus(await buildStatus(deps))).toMatch(/^Echo: not paired\. Pairing is paused after too many wrong codes/);

    deps.tick(HOUR + 1);
    const after = await deps.store.pairingCode();
    expect(await deps.store.tryPair(TEST_SKILL_ID, after.code)).toBe('paired');
    const paired = await buildStatus(deps, { pairingCode: true });
    expect(paired.pairing).toBeUndefined();
    expect(paired).toMatchObject({ skillId: TEST_SKILL_ID, skillIdSource: 'paired' });
    const pairedHtml = dashboardLists(paired);
    expect(pairedHtml).toContain('Echo connected');
    expect(pairedHtml).toContain('data-action="unpair"');
    expect(pairedHtml.indexOf('Alexa skill</h2>')).toBeGreaterThan(pairedHtml.indexOf('Voice conversation'));
  });

  it('does not say a skill was asked for the code when the last call was the forgotten skill at work', async () => {
    const deps = makeDeps();
    const { code } = await deps.store.pairingCode();
    await deps.store.tryPair(TEST_SKILL_ID, code);
    await deps.store.bump('alexaRequests', { lastAlexaAt: deps.now(), lastAlexaRequest: 'LaunchRequest' });
    deps.tick(3 * 60_000);
    await deps.store.unpair();
    const html = dashboardLists(await buildStatus(deps, { pairingCode: true }));
    expect(html).toContain('Pair your Echo');
    expect(html).toContain('No Alexa skill has been asked for the code yet.');
    expect(html).not.toContain('was asked for the code');
  });

  it('says the name the skill was given, on the dashboard and to the Claudes', async () => {
    const deps = makeDeps({ env: { SKILL_NAME: 'Jarvis' } });
    const status = await buildStatus(deps, { pairingCode: true });
    expect(status.skillName).toBe('Jarvis');
    expect(dashboardLists(status)).toContain('“Alexa, open Jarvis”');
    expect(describeStatus(await buildStatus(deps))).toMatch(/^Echo: not paired yet\. The user pairs it by saying "Alexa, open Jarvis"/);
    expect(dashboardLists(await buildStatus(makeDeps(), { pairingCode: true }))).toContain('“Alexa, open Claude Bridge”');
  });

  it('needs no code when the skill is named in the settings', async () => {
    const deps = makeDeps({ env: { ALEXA_SKILL_ID: ' amzn1.ask.skill.from-settings ' } });
    const status = await buildStatus(deps, { pairingCode: true });
    expect(status).toMatchObject({ skillId: 'amzn1.ask.skill.from-settings', skillIdSource: 'env' });
    expect(status.pairing).toBeUndefined();
    const html = dashboardLists(status);
    expect(html).toContain('set by <code>ALEXA_SKILL_ID</code>');
    expect(html).not.toContain('data-action="unpair"');
    expect((await deps.store.getMeta()).pairCode).toBeUndefined();
  });
});
