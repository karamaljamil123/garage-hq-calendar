import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildFiles, readSources } from '../alexa/build-model.mjs';
import { bridgeEndpoint, deployedSkillId, parseArgs, repositoryAround, signedIn, writePackage } from '../alexa/deploy-skill.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'alexa', 'deploy-skill.mjs');
const temp = mkdtempSync(join(tmpdir(), 'echo-bridge-deploy-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
// The runs below need a folder outside any repository, and a program they can start by its path.
const tempInRepository = Boolean(repositoryAround(temp));
const cannotRun = process.platform === 'win32' || tempInRepository;
const SKILL_ID = 'amzn1.ask.skill.11111111-2222-4333-8444-555555555555';

/** A stand-in for the ASK CLI: notes how it was called and leaves the files the real one leaves. */
function fakeAsk(dir: string, { deployStatus = 0 } = {}) {
  const program = join(dir, 'fake-ask.mjs');
  writeFileSync(
    program,
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] === 'configure') {
  mkdirSync(join(homedir(), '.ask'), { recursive: true });
  writeFileSync(join(homedir(), '.ask', 'cli_config'), JSON.stringify({ profiles: { [args[2]]: { token: { access_token: 'x' }, vendor_id: 'M1' } } }));
}
if (args[0] === 'deploy') {
  mkdirSync('.ask', { recursive: true });
  writeFileSync(join('.ask', 'ask-states.json'), JSON.stringify({ profiles: { [args[2]]: { skillId: ${JSON.stringify(SKILL_ID)} } } }));
  process.exit(${deployStatus});
}
`,
  );
  chmodSync(program, 0o755);
  return program;
}

function runScript(args: string[], home: string) {
  const done = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { status: done.status, out: `${done.stdout}${done.stderr}` };
}

const calls = (dir: string): Array<{ args: string[]; cwd: string }> =>
  readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

describe('creating the Alexa skill from a terminal', () => {
  it('takes the bridge\'s address in any of its forms, and nothing that carries the token', () => {
    const endpoint = 'https://bridge.example.workers.dev/alexa';
    for (const given of ['https://bridge.example.workers.dev', ' https://bridge.example.workers.dev/ ', endpoint, `${endpoint}/`, 'HTTPS://Bridge.Example.workers.dev']) {
      expect(bridgeEndpoint(given), given).toBe(endpoint);
    }
    for (const given of [
      'https://bridge.example.workers.dev/mcp/secret-token',
      'https://bridge.example.workers.dev/app/secret-token',
      'https://bridge.example.workers.dev/alexa?token=secret',
      'https://bridge.example.workers.dev/#secret',
      'https://someone:secret@bridge.example.workers.dev',
    ]) {
      expect(() => bridgeEndpoint(given), given).toThrow(/Leave out your token/);
    }
    expect(() => bridgeEndpoint('http://bridge.example.workers.dev')).toThrow(/https/);
    expect(() => bridgeEndpoint('https://bridge.example.workers.dev:8443')).toThrow(/443/);
    expect(() => bridgeEndpoint('my bridge')).toThrow(/not a web address/);
  });

  it('knows a folder inside a repository from one outside', () => {
    const repo = join(temp, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(repositoryAround(join(repo, 'not', 'made', 'yet'))).toBe(repo);
    expect(repositoryAround(repo)).toBe(repo);
    // The temporary folder itself may sit in someone's repository; then this check has nothing to say.
    if (!tempInRepository) expect(repositoryAround(join(temp, 'outside'))).toBeNull();
  });

  it('reads the ASK CLI\'s own files for the sign-in and the skill ID', () => {
    const home = join(temp, 'home-read');
    expect(signedIn('default', home)).toBe(false);
    mkdirSync(join(home, '.ask'), { recursive: true });
    writeFileSync(join(home, '.ask', 'cli_config'), '{ not json');
    expect(signedIn('default', home)).toBe(false);
    writeFileSync(join(home, '.ask', 'cli_config'), JSON.stringify({ profiles: { default: { token: { access_token: 'x' } }, empty: {} } }));
    expect(signedIn('default', home)).toBe(true);
    expect(signedIn('empty', home)).toBe(false);
    expect(signedIn('work', home)).toBe(false);

    const folder = join(temp, 'states');
    expect(deployedSkillId(folder, 'default')).toBeNull();
    mkdirSync(join(folder, '.ask'), { recursive: true });
    writeFileSync(join(folder, '.ask', 'ask-states.json'), JSON.stringify({ profiles: { default: { skillId: SKILL_ID } } }));
    expect(deployedSkillId(folder, 'default')).toBe(SKILL_ID);
    expect(deployedSkillId(folder, 'work')).toBeNull();
  });

  it('writes the package the ASK CLI deploys: where it is, the manifest, a model per language', () => {
    const folder = join(temp, 'package');
    const written = writePackage(folder, { endpoint: 'https://bridge.example.workers.dev/alexa', askProfile: 'work' });
    const locales: string[] = readSources().source.locales;
    expect(written.sort()).toEqual(['ask-resources.json', 'skill-package/skill.json', ...locales.map((l) => `skill-package/interactionModels/custom/${l}.json`)].sort());
    expect(existsSync(join(folder, 'models'))).toBe(false);
    expect(json(join(folder, 'ask-resources.json'))).toEqual({
      askcliResourcesVersion: '2020-03-31',
      profiles: { work: { skillMetadata: { src: './skill-package' } } },
    });
    const { manifest } = json(join(folder, 'skill-package', 'skill.json'));
    expect(manifest.apis.custom.endpoint).toEqual({ uri: 'https://bridge.example.workers.dev/alexa', sslCertificateType: 'Wildcard' });
    expect(Object.keys(manifest.publishingInformation.locales).sort()).toEqual([...locales].sort());
    // Nothing is declared on the owner's behalf: those answers belong to a skill that gets published.
    expect(Object.keys(manifest).sort()).toEqual(['apis', 'manifestVersion', 'publishingInformation']);
    expect(json(join(folder, 'skill-package', 'interactionModels', 'custom', 'en-GB.json')).interactionModel.languageModel.invocationName).toBe('claude bridge');
  });

  it('gives the hand-made package the same file, for the usual profile', () => {
    const files = new Map(buildFiles(readSources(), { package: true, endpoint: 'https://bridge.example.workers.dev/alexa' }) as Array<[string, string]>);
    expect(JSON.parse(files.get('ask-resources.json')!).profiles).toEqual({ default: { skillMetadata: { src: './skill-package' } } });
    expect(new Map(buildFiles(readSources()) as Array<[string, string]>).has('ask-resources.json')).toBe(false);
  });

  it('reads its options', () => {
    expect(parseArgs(['https://b.example.workers.dev'])).toMatchObject({ address: 'https://b.example.workers.dev', profile: 'default', browser: true, proactive: false, packageOnly: false });
    expect(parseArgs(['--dir', '/x', 'https://b', '--invocation', 'my helper', '--proactive', '--profile', 'work', '--no-browser', '--ask', '/bin/ask', '--package-only'])).toMatchObject({
      address: 'https://b', dir: '/x', invocationName: 'my helper', proactive: true, profile: 'work', browser: false, ask: '/bin/ask', packageOnly: true,
    });
    expect(() => parseArgs(['--wat'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['--dir'])).toThrow(/needs a value/);
    expect(() => parseArgs(['https://a', 'https://b'])).toThrow(/one too many/);
  });

  it.skipIf(cannotRun)('signs in once, creates the skill, and afterwards only brings it up to date', () => {
    const dir = join(temp, 'run');
    const home = join(dir, 'home');
    const skill = join(dir, 'skill');
    mkdirSync(home, { recursive: true });
    const ask = fakeAsk(dir);

    const first = runScript(['https://bridge.example.workers.dev', '--dir', skill, '--ask', ask], home);
    expect(first.out).toContain('First, sign in to Amazon.');
    expect(first.out).toContain('answer n');
    expect(first.out).toContain('Now creating the skill.');
    expect(first.out).toContain(`Your skill's ID is ${SKILL_ID}`);
    expect(first.out).toContain('say "Alexa, open claude bridge"');
    expect(first.out).toContain('ALEXA_SKILL_ID');
    expect(first.status).toBe(0);
    expect(calls(dir).map((call) => call.args)).toEqual([
      ['configure', '--profile', 'default'],
      ['deploy', '--profile', 'default'],
    ]);
    expect(calls(dir).every((call) => call.cwd === skill)).toBe(true);
    expect(json(join(skill, 'skill-package', 'skill.json')).manifest.apis.custom.endpoint.uri).toBe('https://bridge.example.workers.dev/alexa');

    const second = runScript(['https://bridge.example.workers.dev/alexa', '--dir', skill, '--ask', ask, '--invocation', 'Garage Helper'], home);
    expect(second.out).not.toContain('sign in to Amazon');
    expect(second.out).toContain(`Now bringing your skill ${SKILL_ID} up to date.`);
    expect(second.out).toContain(`Done. Your skill ${SKILL_ID} is up to date. You open it with "Alexa, open garage helper".`);
    expect(second.out).toContain('set SKILL_NAME on the bridge to "garage helper"');
    // Pairing is for a new skill; this one is paired already.
    expect(second.out).not.toContain('Pair it');
    expect(second.status).toBe(0);
    expect(calls(dir).map((call) => call.args[0])).toEqual(['configure', 'deploy', 'deploy']);
    // The note of which skill this is survives the second run: that is what makes it an update.
    expect(deployedSkillId(skill, 'default')).toBe(SKILL_ID);
  });

  it.skipIf(cannotRun)('signs in by link when asked to, and says so when Amazon\'s tool fails', () => {
    const dir = join(temp, 'fail');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const ask = fakeAsk(dir, { deployStatus: 3 });
    const run = runScript(['https://bridge.example.workers.dev', '--dir', join(dir, 'skill'), '--ask', ask, '--no-browser', '--profile', 'work'], home);
    expect(calls(dir).map((call) => call.args)).toEqual([
      ['configure', '--profile', 'work', '--no-browser'],
      ['deploy', '--profile', 'work'],
    ]);
    expect(run.out).toContain('Open the link below in a browser');
    expect(run.out).toContain("Amazon's tool stopped with an error");
    expect(run.out).toContain(`This folder belongs to the skill ${SKILL_ID}, and running this again continues with it.`);
    expect(run.out).toContain(`delete ${join(dir, 'skill', '.ask')} and run this again to make a new one`);
    expect(run.out).not.toContain('Done.');
    expect(run.status).toBe(1);
  });

  it.skipIf(cannotRun)('warns of a half-made skill when Amazon\'s tool fails before it has noted an ID', () => {
    const dir = join(temp, 'fail-early');
    const home = join(dir, 'home');
    mkdirSync(join(home, '.ask'), { recursive: true });
    writeFileSync(join(home, '.ask', 'cli_config'), JSON.stringify({ profiles: { default: { token: { access_token: 'x' } } } }));
    const ask = join(dir, 'failing-ask.mjs');
    writeFileSync(ask, '#!/usr/bin/env node\nprocess.exit(process.argv[2] === "deploy" ? 1 : 0);\n');
    chmodSync(ask, 0o755);
    const run = runScript(['https://bridge.example.workers.dev', '--dir', join(dir, 'skill'), '--ask', ask], home);
    expect(run.out).not.toContain('sign in to Amazon');
    expect(run.out).toContain("Amazon's tool stopped with an error");
    expect(run.out).toMatch(/If a skill named Claude Bridge now shows at https:\/\/developer\.amazon\.com\/alexa\/console\/ask, Amazon made it before the error: delete it there/);
    expect(run.status).toBe(1);
  });

  it.skipIf(tempInRepository)('stops before Amazon is contacted when the address or the folder is wrong, or only the package is wanted', () => {
    const dir = join(temp, 'stops');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const ask = join(dir, 'never-run');

    const token = runScript(['https://bridge.example.workers.dev/mcp/secret-token', '--dir', join(dir, 'skill'), '--ask', ask], home);
    expect(token.out).toContain('Leave out your token');
    expect(token.out).not.toContain('secret-token');
    expect(token.status).toBe(1);
    expect(existsSync(join(dir, 'skill'))).toBe(false);

    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const inRepo = runScript(['https://bridge.example.workers.dev', '--dir', join(repo, 'skill'), '--ask', ask], home);
    expect(inRepo.out).toMatch(/is inside the repository at .*choose a folder outside it/);
    expect(inRepo.status).toBe(1);
    expect(existsSync(join(repo, 'skill'))).toBe(false);

    const only = runScript(['https://bridge.example.workers.dev', '--dir', join(dir, 'skill'), '--ask', ask, '--package-only'], home);
    expect(only.out).toContain('ask deploy');
    expect(only.status).toBe(0);
    expect(existsSync(join(dir, 'skill', 'ask-resources.json'))).toBe(true);

    const nothing = runScript([], home);
    expect(nothing.out).toContain('node alexa/deploy-skill.mjs https://YOUR-BRIDGE');
    expect(nothing.status).toBe(1);
  });
});
