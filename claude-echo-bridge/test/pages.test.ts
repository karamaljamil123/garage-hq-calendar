import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dashboardPage, voiceModelText } from '../src/web/pages';
import { buildStatus } from '../src/web/status';
import { makeDeps } from './helpers/deps';

const MODELS = join(dirname(fileURLToPath(import.meta.url)), '..', 'alexa', 'models');
const ORIGIN = 'https://bridge.example.workers.dev';
const TOKEN = 'a-token-for-the-tests-0123456789';

type Deps = ReturnType<typeof makeDeps>;
const open = async (deps: Deps, origin = ORIGIN) => dashboardPage(await buildStatus(deps, { pairingCode: true }), origin, TOKEN, 'nonce');
const html = async (deps: Deps, origin = ORIGIN) => (await open(deps, origin)).text();

async function pair(deps: Deps) {
  const { code } = await deps.store.pairingCode();
  expect(await deps.store.tryPair('amzn1.ask.skill.mine', code)).toBe('paired');
}

/** The text a [data-copy] button puts on the clipboard: what a browser reads as the element's textContent. */
function copied(page: string, id: string): string {
  const match = new RegExp(`<(code|pre) id="${id}"[^>]*>([\\s\\S]*?)</\\1>`).exec(page);
  expect(match, id).not.toBeNull();
  return match![2]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

describe('setting up from the dashboard', () => {
  it('starts with the Amazon steps, then the pairing code, then the Claudes', async () => {
    const page = await html(makeDeps());
    const order = ['<h2>Connect your Echo</h2>', '<h2>Pair your Echo</h2>', '<h2>Connect your Claudes</h2>', '<h2>Say something on the Echo</h2>'].map((heading) => page.indexOf(heading));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(page).toContain('<details open>');
  });

  it('moves each part out of the way once it is done', async () => {
    const deps = makeDeps();
    await pair(deps);
    await deps.store.bump('mcpCalls', { lastMcpAt: deps.now() });
    const page = await html(deps);
    const say = page.indexOf('<h2>Say something on the Echo</h2>');
    expect(page.indexOf('<h2>Connect your Claudes</h2>')).toBeGreaterThan(say);
    expect(page.indexOf('<h2>Connect your Echo</h2>')).toBeGreaterThan(say);
    expect(page.split('<h2>Connect your Echo</h2>')).toHaveLength(2);
    expect(page.split('<h2>Connect your Claudes</h2>')).toHaveLength(2);
    expect(page).toContain('<details>');
    expect(page).not.toContain('<details open>');
    // The steps stay within reach: an update of the voice model is pasted the same way.
    expect(page).toContain('data-copy="voice-model"');
  });

  it('copies the addresses and the very voice model that is in the repository', async () => {
    const page = await html(makeDeps());
    expect(copied(page, 'alexa')).toBe(`${ORIGIN}/alexa`);
    expect(copied(page, 'connector')).toBe(`${ORIGIN}/mcp/${TOKEN}`);
    expect(copied(page, 'cli')).toBe(`claude mcp add --transport http --scope user echo-bridge ${ORIGIN}/mcp --header "Authorization: Bearer ${TOKEN}"`);
    expect(JSON.parse(copied(page, 'voice-model'))).toEqual(JSON.parse(readFileSync(join(MODELS, 'en-US.json'), 'utf8')));
    for (const id of page.matchAll(/data-copy="([^"]+)"/g)) copied(page, id[1]!);
  });

  it('needs one voice model for every kind of English', () => {
    const files = readdirSync(MODELS).filter((name) => name.endsWith('.json'));
    expect(files.length).toBeGreaterThan(1);
    expect(new Set(files.map((name) => readFileSync(join(MODELS, name), 'utf8'))).size).toBe(1);
  });

  it('gives the voice model the name the skill is opened by', async () => {
    const page = await html(makeDeps({ env: { SKILL_NAME: 'Garage Helper' } }));
    const model = JSON.parse(copied(page, 'voice-model'));
    const original = JSON.parse(voiceModelText('Claude Bridge'));
    expect(model.interactionModel.languageModel.invocationName).toBe('garage helper');
    model.interactionModel.languageModel.invocationName = 'claude bridge';
    expect(model).toEqual(original);
    expect(page).toContain('Name it <b>Garage Helper</b>');
    expect(page).toContain('“Alexa, open Garage Helper”');
  });

  it('names the certificate choice that fits the address', async () => {
    const wildcard = 'My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority';
    const own = 'My development endpoint has a certificate from a trusted certificate authority';
    const free = await html(makeDeps());
    expect(free).toContain(wildcard);
    expect(free).not.toContain(own);
    for (const origin of ['https://echo.example.com', 'https://workers.dev.example.com']) {
      const custom = await html(makeDeps(), origin);
      expect(custom, origin).toContain(own);
      expect(custom, origin).not.toContain(wildcard);
    }
  });

  it('tells no other site the address of this page, which holds the token', async () => {
    const response = await open(makeDeps());
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const links = [...(await response.text()).matchAll(/<a [^>]*>/g)].map((match) => match[0]);
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toContain('rel="noopener noreferrer"');
      expect(link).not.toContain(TOKEN);
    }
  });
});
