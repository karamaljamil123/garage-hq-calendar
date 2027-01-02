import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dashboardLists, dashboardPage, landingPage, voiceModelFile, voiceModelText } from '../src/web/pages';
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

async function callFromEcho(deps: Deps) {
  await deps.store.bump('alexaRequests', { lastAlexaAt: deps.now() });
}

async function callFromClaude(deps: Deps) {
  await deps.store.bump('mcpCalls', { lastMcpAt: deps.now() });
}

const CARDS = { 'Connect your Echo': 'echo', 'Pair your Echo': 'code', 'Alexa skill': 'skill', 'Claude → Echo': 'lists', 'Connect your Claudes': 'claudes', 'Turn on voice answers': 'key', 'Say something on the Echo': 'say' };
/** The cards of a page in the order they are shown, each once. */
function cards(page: string): string[] {
  const found = Object.entries(CARDS).map(([heading, name]) => ({ name, at: page.indexOf(`<h2>${heading}`), last: page.lastIndexOf(`<h2>${heading}`) })).filter(({ at }) => at >= 0);
  for (const { name, at, last } of found) expect(at, `${name} is shown once`).toBe(last);
  return found.sort((a, b) => a.at - b.at).map(({ name }) => name);
}

/** The text a [data-copy] button puts on the clipboard: what a browser reads as the element's textContent. */
function copied(page: string, id: string): string {
  const match = new RegExp(`<(code|pre) id="${id}"[^>]*>([\\s\\S]*?)</\\1>`).exec(page);
  expect(match, id).not.toBeNull();
  return match![2]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

describe('setting up from the dashboard', () => {
  it('puts the next step first and moves what is done to the end', async () => {
    const fresh = makeDeps();
    expect(cards(await html(fresh))).toEqual(['echo', 'code', 'lists', 'claudes', 'say']);
    expect(await html(fresh)).toContain("<details open>\n<summary>Six steps on Amazon's site");

    // A skill called, so it exists: now the code comes first.
    await callFromEcho(fresh);
    expect(cards(await html(fresh))).toEqual(['code', 'lists', 'claudes', 'say', 'echo']);
    for (const gone of ['<details open>', 'shown below under “Pair your Echo”']) expect(await html(fresh)).not.toContain(gone);

    await pair(fresh);
    expect(cards(await html(fresh))).toEqual(['claudes', 'lists', 'skill', 'say', 'echo']);
    await callFromClaude(fresh);
    const done = await html(fresh);
    expect(cards(done)).toEqual(['lists', 'skill', 'say', 'claudes', 'echo']);
    // The steps of both stay within reach, folded: an update of the voice model is pasted the same way.
    expect(done).not.toContain('<details open>');
    expect(done.match(/<summary>Done\. The steps, in case you need them again<\/summary>/g)).toHaveLength(2);
    expect(done).toContain('data-copy="voice-model"');
    expect(done).toContain('>Add it to Claude</a>');

    // Forgetting the skill does not undo it at Amazon.
    await fresh.store.unpair();
    expect(cards(await html(fresh))).toEqual(['code', 'lists', 'say', 'claudes', 'echo']);

    const claudeFirst = makeDeps();
    await callFromClaude(claudeFirst);
    expect(cards(await html(claudeFirst))).toEqual(['echo', 'code', 'lists', 'say', 'claudes']);
  });

  it('lets an open page see that a step was done since it was made', async () => {
    const deps = makeDeps({ brainAvailable: false });
    const marker = async () => /data-setup="([^"]*)"/.exec(dashboardLists(await buildStatus(deps, { pairingCode: true })))?.[1];
    const made = async () => /const setup = ("[^"]*");/.exec(await html(deps))?.[1];
    const seen: unknown[] = [];
    for (const step of [async () => {}, () => callFromEcho(deps), () => pair(deps), () => callFromClaude(deps), () => deps.store.unpair(), async () => void Object.assign(deps.brain, { available: true }), async () => void (deps.env.SKILL_NAME = "Pat's Garage")]) {
      await step();
      expect(JSON.parse((await made())!)).toBe((await marker())!.replace('&#39;', "'"));
      seen.push(await marker());
    }
    expect(seen).toEqual(['Claude Bridge', 'skill Claude Bridge', 'echo Claude Bridge', 'echo claudes Claude Bridge', 'skill claudes Claude Bridge', 'skill claudes voice Claude Bridge', 'skill claudes voice Pat&#39;s Garage']);
  });

  it('invites to a voice conversation only where one is possible, and says how to get there', async () => {
    const invitation = 'No voice conversation yet. Say “Alexa, open Claude Bridge”.';
    const withKey = await html(makeDeps());
    expect(withKey).toContain(invitation);
    expect(cards(withKey)).not.toContain('key');

    const deps = makeDeps({ brainAvailable: false });
    const keyless = await html(deps);
    expect(keyless).not.toContain(invitation);
    expect(keyless).toContain('they need a Claude API key. The steps are below, under “Turn on voice answers”.');
    expect(cards(keyless)).toEqual(['echo', 'code', 'lists', 'claudes', 'key', 'say']);
    expect(copied(keyless, 'key-name')).toBe('ANTHROPIC_API_KEY');
    // The key is shown only once, and copying the name after it would push it off the clipboard.
    expect(keyless.indexOf('data-copy="key-name"')).toBeLessThan(keyless.indexOf('Copy the key'));

    await pair(deps);
    await callFromClaude(deps);
    expect(cards(await html(deps))).toEqual(['lists', 'skill', 'key', 'say', 'claudes', 'echo']);
  });

  it('offers the voice model as a file too, with the same text', async () => {
    const page = await html(makeDeps());
    expect(page).toContain('<a href="?part=voice-model" download="voice-model.json">');
    const file = voiceModelFile('Claude Bridge');
    expect(file.headers.get('content-disposition')).toBe('attachment; filename="voice-model.json"');
    expect(file.headers.get('content-type')).toContain('application/json');
    expect(await file.text()).toBe(copied(page, 'voice-model'));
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

  it('opens Claude with the name and the address of the connector filled in', async () => {
    const page = await html(makeDeps());
    const link = /<a class="button" href="([^"]+)"[^>]*>Add it to Claude<\/a>/.exec(page)![1]!.replace(/&amp;/g, '&');
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe('https://claude.ai/customize/connectors');
    expect(Object.fromEntries(url.searchParams)).toEqual({ modal: 'add-custom-connector', connectorName: 'Echo Bridge', connectorUrl: copied(page, 'connector') });
  });

  it('gives the token to no other site, except to Claude in the address of its own connector', async () => {
    const response = await open(makeDeps({ brainAvailable: false }));
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const away = [...(await response.text()).matchAll(/<a [^>]*href="https?:[^>]*>/g)].map((match) => match[0]);
    expect(away).toHaveLength(5);
    for (const link of away) expect(link).toContain('rel="noopener noreferrer"');
    const withToken = away.filter((link) => link.includes(TOKEN));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]).toContain('href="https://claude.ai/');
  });
});

describe('the scripts of both pages', () => {
  it('can be read by a browser, whatever the token and the name of the skill', async () => {
    const pages = [await landingPage(true, 'n').text(), await html(makeDeps()), await html(makeDeps({ env: { SKILL_NAME: '</script>`${x}\\' } }))];
    for (const page of pages) {
      const scripts = [...page.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
      expect(scripts).toHaveLength(1);
      expect(() => new Function(scripts[0]!)).not.toThrow();
    }
  });
});

describe('the front page', () => {
  it('asks the owner for the token and gives strangers nothing but that question', async () => {
    const response = landingPage(true, 'abc123');
    const page = await response.text();
    expect(page).toContain('The bridge is running.');
    expect(page).toMatch(/<input id="token" type="password" autocomplete="current-password"/);
    expect(page).toContain('<script nonce="abc123">');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'nonce-abc123'");
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('says how to set a token while there is none, and runs no script then', async () => {
    const response = landingPage(false, 'abc123');
    const page = await response.text();
    expect(page).toContain('the bridge needs its token');
    expect(page).toContain('BRIDGE_TOKEN');
    expect(page).toContain('at least 16 characters');
    expect(page).not.toContain('<script');
    expect(page).not.toContain('<input');
  });
});

describe("Cloudflare's setup page", () => {
  const root = join(MODELS, '..', '..');
  const settings = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  it('is told what each setting in the example file is for', () => {
    const example = readFileSync(join(root, '.dev.vars.example'), 'utf8').split('\n').filter((line) => /^[A-Z_]+=/.test(line));
    expect(Object.keys(settings.cloudflare.bindings).sort()).toEqual(example.map((line) => line.slice(0, line.indexOf('='))).sort());
    for (const { description } of Object.values<{ description: string }>(settings.cloudflare.bindings)) expect(description.length).toBeGreaterThan(20);
    expect(settings.cloudflare.bindings.BRIDGE_TOKEN.description).toContain('at least 16 characters');
  });

  it('builds with a Node version that the deploy tool accepts', () => {
    const pinned = readFileSync(join(root, '.node-version'), 'utf8').trim();
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const [major, minor] = pinned.split('.').map(Number) as [number, number];
    const [, needMajor, needMinor] = /^>=(\d+)\.(\d+)$/.exec(settings.engines.node)!.map(Number) as [number, number, number];
    expect(major > needMajor || (major === needMajor && minor >= needMinor)).toBe(true);
  });
});
