import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildFiles, buildManifest, buildModel, PLACEHOLDER_ENDPOINT, readSources, validateEndpoint, validateModel } from '../alexa/build-model.mjs';
import { handleAlexa } from '../src/alexa/handler';
import { intent, speechOf } from './helpers/alexa-requests.mjs';
import { makeDeps } from './helpers/deps';

const sources = readSources();
const model = buildModel(sources);
const intents = model.interactionModel.languageModel.intents as Array<{ name: string; slots?: Array<{ name: string; type: string }>; samples: string[] }>;
const clone = () => structuredClone(model);

describe('the Alexa interaction model', () => {
  it('follows Amazon\'s rules', () => {
    expect(validateModel(model)).toEqual([]);
    expect(model.interactionModel.languageModel.invocationName).toBe('claude bridge');
    expect(intents.length).toBeGreaterThan(60);
  });

  it('is what the committed files contain', () => {
    for (const [path, contents] of buildFiles(sources)) {
      const onDisk = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'alexa', path), 'utf8');
      expect(onDisk, `${path} is out of date; run "npm run alexa:model"`).toBe(contents);
    }
  });

  it('lets Alexa hand over a whole sentence as free text', () => {
    const { dialog, prompts, languageModel } = model.interactionModel;
    expect(dialog.delegationStrategy).toBe('SKILL_RESPONSE');
    expect(dialog.intents).toEqual([
      {
        name: 'ChatIntent',
        confirmationRequired: false,
        prompts: {},
        slots: [{ name: 'query', type: 'AMAZON.SearchQuery', confirmationRequired: false, elicitationRequired: true, prompts: { elicitation: prompts[0].id } }],
      },
    ]);
    expect(languageModel.intents[0]).toMatchObject({ name: 'ChatIntent', slots: [{ name: 'query', type: 'AMAZON.SearchQuery', samples: ['{query}'] }] });
  });

  it('is understood by the bridge, intent by intent', async () => {
    for (const entry of intents) {
      const deps = makeDeps();
      const slots = Object.fromEntries((entry.slots ?? []).map((slot) => [slot.name, slot.type === 'ModelName' ? 'haiku' : 'the weather in paris']));
      const meta = await deps.store.getMeta();
      const response = await handleAlexa(deps, intent(entry.name, slots) as never, meta, { startedAt: Date.now() });
      await deps.settle();
      const speech = speechOf(response);
      expect(speech, entry.name).not.toBe('');
      // The fallback intent is the one place where "I didn't catch that" is the right answer.
      if (entry.name === 'AMAZON.FallbackIntent') expect(speech).toBe("Sorry, I didn't catch that.");
      else expect(speech, entry.name).not.toMatch(/went wrong|didn't catch/);
      expect((await deps.store.getMeta()).lastError, entry.name).toBeUndefined();
    }
  });

  it('puts the opening words of a one-shot question back', async () => {
    for (const lead of sources.leads as Array<{ intent: string; phrase: string }>) {
      const deps = makeDeps();
      const meta = await deps.store.getMeta();
      await handleAlexa(deps, intent(lead.intent, { query: 'purple elephants like to do' }) as never, meta, { startedAt: Date.now() });
      await deps.settle();
      const expected = `${lead.phrase} purple elephants like to do`;
      expect(deps.brainCalls[0]?.text.toLowerCase(), lead.intent).toBe(expected);
    }
  });

  it('marks notes for a particular Claude', async () => {
    const deps = makeDeps();
    for (const name of ['NoteIntent', 'NoteForCodeIntent', 'NoteForCoworkIntent']) {
      await handleAlexa(deps, intent(name, { note: 'rerun the tests' }) as never, await deps.store.getMeta(), { startedAt: Date.now() });
    }
    expect((await deps.store.takeNotes({ peek: true })).map((n) => n.text)).toEqual(['Rerun the tests', 'For Claude Code: Rerun the tests', 'For Cowork: Rerun the tests']);
  });
});

describe('the model checks', () => {
  const problemsAfter = (change: (m: ReturnType<typeof clone>) => void) => {
    const broken = clone();
    change(broken);
    return validateModel(broken).join('\n');
  };
  const find = (m: ReturnType<typeof clone>, name: string) => m.interactionModel.languageModel.intents.find((i: { name: string }) => i.name === name);

  it('catch the mistakes Amazon would reject', () => {
    expect(problemsAfter((m) => find(m, 'StatusIntent').samples.push('read my messages'))).toMatch(/"read my messages" is a sample for both ReadMessagesIntent and StatusIntent/);
    expect(problemsAfter((m) => find(m, 'ChatIntent').samples.push('{query}'))).toMatch(/needs words around the AMAZON\.SearchQuery slot/);
    expect(problemsAfter((m) => find(m, 'StatusIntent').samples.push('status 2'))).toMatch(/spell out numbers/);
    expect(problemsAfter((m) => find(m, 'StatusIntent').samples.push('Status Please'))).toMatch(/lowercase letters/);
    expect(problemsAfter((m) => find(m, 'SetModelIntent').samples.push('use {model} for {query}'))).toMatch(/uses a slot the intent does not have/);
    expect(problemsAfter((m) => find(m, 'SkipIntent').samples.push('stop'))).toMatch(/built-in intents/);
    expect(problemsAfter((m) => (find(m, 'SkipIntent').samples = []))).toMatch(/SkipIntent has no sample phrases/);
    expect(problemsAfter((m) => (m.interactionModel.prompts = []))).toMatch(/collected by Alexa but has no prompt/);
    expect(problemsAfter((m) => m.interactionModel.languageModel.intents.pop())).toEqual('');
    expect(problemsAfter((m) => (m.interactionModel.languageModel.intents = m.interactionModel.languageModel.intents.filter((i: { name: string }) => i.name !== 'AMAZON.StopIntent')))).toMatch(
      /must include AMAZON\.StopIntent/,
    );
  });

  it('refuse wake phrases Alexa will not accept', () => {
    const problems = (invocationName: string) => validateModel(buildModel(sources, { invocationName })).join('\n');
    expect(problems('my helper')).toBe('');
    expect(problems('claude')).toMatch(/at least two words/);
    expect(problems('open claude')).toMatch(/launch word "open"/);
    expect(problems('echo friend')).toMatch(/must not contain "echo"/);
    expect(problems('claude 2')).toMatch(/lowercase letters/);
  });

  it('keep the bridge token out of the Alexa endpoint', () => {
    expect(validateEndpoint(PLACEHOLDER_ENDPOINT)).toEqual([]);
    expect(validateEndpoint('https://bridge.example.workers.dev/alexa')).toEqual([]);
    expect(validateEndpoint('http://bridge.example.workers.dev/alexa').join()).toMatch(/https/);
    expect(validateEndpoint('https://bridge.example.workers.dev/mcp/secret-token').join()).toMatch(/must end in \/alexa/);
    expect(validateEndpoint('https://bridge.example.workers.dev/alexa?token=x').join()).toMatch(/must not carry your bridge token/);
    expect(validateEndpoint('not a url').join()).toMatch(/not a web address/);
  });

  it('build a skill package for either kind of address', () => {
    type Manifest = { apis: { custom: { endpoint: unknown } }; events?: { publications: unknown }; permissions?: unknown };
    const workers: Manifest = buildManifest({ locales: ['en-GB'], endpoint: 'https://bridge.example.workers.dev/alexa' }).manifest;
    expect(workers.apis.custom.endpoint).toEqual({ uri: 'https://bridge.example.workers.dev/alexa', sslCertificateType: 'Wildcard' });
    expect(workers.events).toBeUndefined();
    const custom: Manifest = buildManifest({ locales: ['en-GB'], endpoint: 'https://echo.example.com/alexa', proactive: true }).manifest;
    expect(custom.apis.custom.endpoint).toEqual({ uri: 'https://echo.example.com/alexa', sslCertificateType: 'Trusted' });
    expect(custom.permissions).toEqual([{ name: 'alexa::devices:all:notifications:write' }]);
    expect(custom.events?.publications).toEqual([{ eventName: 'AMAZON.MessageAlert.Activated' }]);
  });
});
