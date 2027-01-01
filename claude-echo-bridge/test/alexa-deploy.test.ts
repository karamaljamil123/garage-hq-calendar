import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildFiles, readSources } from '../alexa/build-model.mjs';
import { bridgeEndpoint, commandLine, deployedSkillId, lastSettings, parseArgs, repositoryAround, savedSignIn, signedIn, writePackage } from '../alexa/deploy-skill.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'alexa', 'deploy-skill.mjs');
const temp = mkdtempSync(join(tmpdir(), 'echo-bridge-deploy-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
// The runs below need a folder outside any repository, and a program they can start by its path.
const tempInRepository = Boolean(repositoryAround(temp));
const windows = process.platform === 'win32';
const cannotRun = windows || tempInRepository;
const SKILL_ID = 'amzn1.ask.skill.11111111-2222-4333-8444-555555555555';
const BRIDGE = 'https://bridge.example.workers.dev';
const signIn = (vendorId?: string) => JSON.stringify({ profiles: { default: { token: { access_token: 'x' }, ...(vendorId ? { vendor_id: vendorId } : {}) } } });

/**
 * A stand-in for the ASK CLI: notes how it was called and leaves the files the real one leaves.
 * With registerLater, the first sign-in ends the way it does for an Amazon account that is not a
 * developer account yet: the token is saved, no Vendor ID is found, and the tool fails.
 */
function fakeAsk(dir: string, { deployStatus = 0, registerLater = false } = {}) {
  const program = join(dir, 'fake-ask.mjs');
  writeFileSync(
    program,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args[0] === 'configure') {
  const registered = ${JSON.stringify(join(dir, 'registered'))};
  const halfway = ${JSON.stringify(registerLater)} && !existsSync(registered);
  mkdirSync(join(homedir(), '.ask'), { recursive: true });
  writeFileSync(join(homedir(), '.ask', 'cli_config'), JSON.stringify({ profiles: { [args[2]]: { token: { access_token: 'x' }, ...(halfway ? {} : { vendor_id: 'M1' }) } } }));
  if (halfway) {
    writeFileSync(registered, '');
    console.error('[Error]: There is no Vendor ID associated with your account.');
    process.exit(1);
  }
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

function runNode(file: string, args: string[], home: string) {
  const done = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { status: done.status, out: `${done.stdout}${done.stderr}` };
}
const runScript = (args: string[], home: string) => runNode(script, args, home);

const calls = (dir: string): Array<{ args: string[]; cwd: string }> =>
  readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

const manifestOf = (folder: string) => json(join(folder, 'skill-package', 'skill.json')).manifest;
const nameIn = (folder: string) => json(join(folder, 'skill-package', 'interactionModels', 'custom', 'en-US.json')).interactionModel.languageModel.invocationName;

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
    // The answer is where the repository really is, which a temporary folder's own path may not show.
    expect(repositoryAround(join(repo, 'not', 'made', 'yet'))).toBe(realpathSync(repo));
    expect(repositoryAround(repo)).toBe(realpathSync(repo));
    // The temporary folder itself may sit in someone's repository; then this check has nothing to say.
    if (!tempInRepository) expect(repositoryAround(join(temp, 'outside'))).toBeNull();
  });

  it.skipIf(windows)('is not led into a repository by a link', () => {
    const repo = join(temp, 'linked-repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'sub'));
    symlinkSync(join(repo, 'sub'), join(temp, 'way-in'));
    expect(repositoryAround(join(temp, 'way-in', 'skill'))).toBe(realpathSync(repo));
    expect(repositoryAround(join(temp, 'way-in'))).toBe(realpathSync(repo));
    if (tempInRepository) return;
    // And a link that leads out of a repository leads out of it.
    mkdirSync(join(temp, 'elsewhere'));
    symlinkSync(join(temp, 'elsewhere'), join(repo, 'way-out'));
    expect(repositoryAround(join(repo, 'way-out', 'skill'))).toBeNull();

    const home = join(temp, 'linked-home');
    mkdirSync(home);
    const run = runScript([BRIDGE, '--dir', join(temp, 'way-in', 'skill'), '--package-only'], home);
    expect(run.out).toMatch(/is inside the repository at .*choose a folder outside it/);
    expect(run.status).toBe(1);
    expect(existsSync(join(repo, 'sub', 'skill'))).toBe(false);
  });

  it('reads the ASK CLI\'s own files for the sign-in and the skill ID', () => {
    const home = join(temp, 'home-read');
    expect(signedIn('default', home)).toBe(false);
    mkdirSync(join(home, '.ask'), { recursive: true });
    writeFileSync(join(home, '.ask', 'cli_config'), '{ not json');
    expect(signedIn('default', home)).toBe(false);
    writeFileSync(join(home, '.ask', 'cli_config'), JSON.stringify({ profiles: { default: { token: { access_token: 'x' }, vendor_id: 'M1ABC' }, halfway: { token: { access_token: 'x' } }, empty: {} } }));
    expect(signedIn('default', home)).toBe(true);
    expect(savedSignIn('default', home)).toEqual({ vendorId: 'M1ABC' });
    // A token without a Vendor ID is a sign-in that stopped before the developer account was found.
    expect(signedIn('halfway', home)).toBe(false);
    expect(savedSignIn('halfway', home)).toBeNull();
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
    expect(lastSettings(folder)).toEqual({});
    const written = writePackage(folder, { endpoint: 'https://bridge.example.workers.dev/alexa', askProfile: 'work' });
    const locales: string[] = readSources().source.locales;
    expect(written.sort()).toEqual(['ask-resources.json', 'skill-package/skill.json', ...locales.map((l) => `skill-package/interactionModels/custom/${l}.json`)].sort());
    expect(existsSync(join(folder, 'models'))).toBe(false);
    expect(json(join(folder, 'ask-resources.json'))).toEqual({
      askcliResourcesVersion: '2020-03-31',
      profiles: { work: { skillMetadata: { src: './skill-package' } } },
    });
    const manifest = manifestOf(folder);
    expect(manifest.apis.custom.endpoint).toEqual({ uri: 'https://bridge.example.workers.dev/alexa', sslCertificateType: 'Wildcard' });
    expect(Object.keys(manifest.publishingInformation.locales).sort()).toEqual([...locales].sort());
    // Nothing is declared on the owner's behalf: those answers belong to a skill that gets published.
    expect(Object.keys(manifest).sort()).toEqual(['apis', 'manifestVersion', 'publishingInformation']);
    expect(json(join(folder, 'skill-package', 'interactionModels', 'custom', 'en-GB.json')).interactionModel.languageModel.invocationName).toBe('claude bridge');
    expect(lastSettings(folder)).toEqual({ proactive: false, invocationName: 'claude bridge', profile: 'work' });

    writePackage(folder, { endpoint: 'https://bridge.example.workers.dev/alexa', proactive: true, invocationName: 'Garage Helper' });
    expect(lastSettings(folder)).toEqual({ proactive: true, invocationName: 'garage helper', profile: 'default' });
    // A package someone damaged is no reason to stop: what can still be read is kept.
    writeFileSync(join(folder, 'skill-package', 'skill.json'), '{ not json');
    expect(lastSettings(folder)).toEqual({ invocationName: 'garage helper', profile: 'default' });
    // Without the file that names the profile, the one skill made from this folder says whose it is.
    writeFileSync(join(folder, 'ask-resources.json'), '{ not json');
    expect(lastSettings(folder)).toEqual({ invocationName: 'garage helper' });
    mkdirSync(join(folder, '.ask'), { recursive: true });
    writeFileSync(join(folder, '.ask', 'ask-states.json'), JSON.stringify({ profiles: { echo: { skillId: SKILL_ID }, unused: {} } }));
    expect(lastSettings(folder).profile).toBe('echo');
    // Two skills from one folder: there is no telling which is meant, so nothing is assumed.
    writeFileSync(join(folder, '.ask', 'ask-states.json'), JSON.stringify({ profiles: { echo: { skillId: SKILL_ID }, work: { skillId: SKILL_ID } } }));
    expect(lastSettings(folder).profile).toBeUndefined();
    // A name that could not be passed on a command line is not taken over.
    writeFileSync(join(folder, 'ask-resources.json'), JSON.stringify({ profiles: { 'a b; c': {} } }));
    expect(lastSettings(folder).profile).toBeUndefined();
  });

  it('gives the hand-made package the same file, for the usual profile', () => {
    const files = new Map(buildFiles(readSources(), { package: true, endpoint: 'https://bridge.example.workers.dev/alexa' }) as Array<[string, string]>);
    expect(JSON.parse(files.get('ask-resources.json')!).profiles).toEqual({ default: { skillMetadata: { src: './skill-package' } } });
    expect(new Map(buildFiles(readSources()) as Array<[string, string]>).has('ask-resources.json')).toBe(false);
  });

  it('reads its options', () => {
    const plain = parseArgs(['https://b.example.workers.dev']);
    expect(plain).toMatchObject({ address: 'https://b.example.workers.dev', browser: true, packageOnly: false });
    // Saying nothing about the add-on, the name or the profile is different from choosing the usual one.
    expect(plain.proactive).toBeUndefined();
    expect(plain.invocationName).toBeUndefined();
    expect(plain.profile).toBeUndefined();
    expect(parseArgs(['--dir', '/x', 'https://b', '--invocation', 'my helper', '--proactive', '--profile', 'work', '--no-browser', '--ask', '/bin/ask', '--package-only'])).toMatchObject({
      address: 'https://b', dir: '/x', invocationName: 'my helper', proactive: true, profile: 'work', browser: false, ask: '/bin/ask', packageOnly: true,
    });
    expect(parseArgs(['https://b', '--no-proactive']).proactive).toBe(false);
    expect(parseArgs(['https://b', '--profile', 'My_work-2']).profile).toBe('My_work-2');
    expect(() => parseArgs(['--wat'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['--dir'])).toThrow(/needs a value/);
    expect(() => parseArgs(['https://a', 'https://b'])).toThrow(/one too many/);
    for (const profile of ['default; echo x', 'two words', 'a&b', '', '$(id)']) {
      expect(() => parseArgs(['https://b', '--profile', profile]), profile).toThrow(/cannot be a profile name/);
    }
  });

  it('puts a program and its values on one command line, with quotes where a part needs them', () => {
    expect(commandLine(['npx', '--yes', 'ask-cli@2.30.7', 'deploy', '--profile', 'default'])).toBe('npx --yes ask-cli@2.30.7 deploy --profile default');
    expect(commandLine(['C:\\Program Files\\nodejs\\ask.cmd', 'configure', '--profile', 'work', '--no-browser'])).toBe('"C:\\Program Files\\nodejs\\ask.cmd" configure --profile work --no-browser');
    expect(commandLine(['C:\\Users\\R&D\\ask.cmd', '--version'])).toBe('"C:\\Users\\R&D\\ask.cmd" --version');
  });

  it.skipIf(cannotRun)('signs in once, creates the skill, and afterwards only brings it up to date', () => {
    const dir = join(temp, 'run');
    const home = join(dir, 'home');
    const skill = join(dir, 'skill');
    mkdirSync(home, { recursive: true });
    const ask = fakeAsk(dir);

    const first = runScript([BRIDGE, '--dir', skill, '--ask', ask], home);
    expect(first.out).toContain('First, sign in to Amazon.');
    expect(first.out).toContain('answer n');
    expect(first.out).toContain('Now creating the skill.');
    expect(first.out).toContain(`Your skill's ID is ${SKILL_ID}`);
    expect(first.out).toContain('say "Alexa, open claude bridge"');
    expect(first.out).toContain('ALEXA_SKILL_ID');
    // The usual name needs no setting on the bridge, and nothing was chosen before.
    expect(first.out).not.toContain('SKILL_NAME');
    expect(first.out).not.toContain('Kept from the last run');
    expect(first.status).toBe(0);
    expect(calls(dir).map((call) => call.args)).toEqual([
      ['configure', '--profile', 'default'],
      ['deploy', '--profile', 'default'],
    ]);
    expect(calls(dir).every((call) => call.cwd === skill)).toBe(true);
    expect(manifestOf(skill).apis.custom.endpoint.uri).toBe('https://bridge.example.workers.dev/alexa');

    const second = runScript(['https://bridge.example.workers.dev/alexa', '--dir', skill, '--ask', ask, '--invocation', 'Garage Helper'], home);
    expect(second.out).not.toContain('sign in to Amazon');
    // Whose account it is was settled when the skill was made.
    expect(second.out).not.toContain('Using the Amazon sign-in');
    expect(second.out).toContain(`Now bringing your skill ${SKILL_ID} up to date.`);
    expect(second.out).toContain(`Done. Your skill ${SKILL_ID} is up to date. You open it with "Alexa, open garage helper".`);
    expect(second.out).toContain('set SKILL_NAME on the bridge to "garage helper"');
    // Pairing is for a new skill; this one is paired already.
    expect(second.out).not.toContain('Pair it');
    expect(second.status).toBe(0);
    expect(calls(dir).map((call) => call.args[0])).toEqual(['configure', 'deploy', 'deploy']);
    // The note of which skill this is survives the second run: that is what makes it an update.
    expect(deployedSkillId(skill, 'default')).toBe(SKILL_ID);

    // The plain command, as the guide gives it for later updates, keeps the name chosen before.
    const third = runScript([BRIDGE, '--dir', skill, '--ask', ask], home);
    expect(third.out).toContain('Kept from the last run: the name "garage helper" (--invocation changes it).');
    expect(third.out).toContain('You open it with "Alexa, open garage helper".');
    // The name may have reached Amazon only with this run, so the reminder comes with it.
    expect(third.out).toContain('If you have not yet, set SKILL_NAME on the bridge to "garage helper" as well.');
    expect(third.status).toBe(0);
    expect(nameIn(skill)).toBe('garage helper');

    const back = runScript([BRIDGE, '--dir', skill, '--ask', ask, '--invocation', 'claude bridge'], home);
    expect(back.out).not.toContain('Kept from the last run');
    expect(back.out).toContain('You open it with "Alexa, open claude bridge".');
    expect(nameIn(skill)).toBe('claude bridge');
  });

  it.skipIf(tempInRepository)('keeps the notification add-on and the name from run to run, until told otherwise', () => {
    const dir = join(temp, 'kept');
    const home = join(dir, 'home');
    const skill = join(dir, 'skill');
    mkdirSync(home, { recursive: true });
    const write = (...more: string[]) => runScript([BRIDGE, '--dir', skill, '--package-only', ...more], home);

    expect(write('--proactive').out).not.toContain('Kept from the last run');
    expect(Object.keys(manifestOf(skill))).toEqual(expect.arrayContaining(['events', 'permissions']));

    const plain = write();
    expect(plain.out).toContain('Kept from the last run: the notification add-on (--no-proactive takes it off).');
    expect(plain.status).toBe(0);
    expect(manifestOf(skill).events.publications).toEqual([{ eventName: 'AMAZON.MessageAlert.Activated' }]);
    expect(manifestOf(skill).permissions).toEqual([{ name: 'alexa::devices:all:notifications:write' }]);

    // Renaming the skill does not take the add-on off, and the other way round.
    const renamed = write('--invocation', 'garage helper');
    expect(renamed.out).toContain('Kept from the last run: the notification add-on (--no-proactive takes it off).');
    expect(manifestOf(skill).events).toBeDefined();
    expect(nameIn(skill)).toBe('garage helper');
    expect(manifestOf(skill).publishingInformation.locales['en-US'].examplePhrases[0]).toBe('Alexa, open garage helper');
    expect(write().out).toContain('Kept from the last run: the name "garage helper" (--invocation changes it), and the notification add-on (--no-proactive takes it off).');

    const off = write('--no-proactive');
    expect(off.out).toContain('Kept from the last run: the name "garage helper" (--invocation changes it).');
    expect(off.out).not.toContain('add-on');
    expect(Object.keys(manifestOf(skill)).sort()).toEqual(['apis', 'manifestVersion', 'publishingInformation']);
    // And off stays off.
    write();
    expect(manifestOf(skill).events).toBeUndefined();
    expect(nameIn(skill)).toBe('garage helper');
  });

  it.skipIf(cannotRun)('says whose sign-in it uses when it makes a skill without asking for one, and names a new skill\'s own name', () => {
    const dir = join(temp, 'reused');
    const home = join(dir, 'home');
    mkdirSync(join(home, '.ask'), { recursive: true });
    writeFileSync(join(home, '.ask', 'cli_config'), signIn('M1ABCDEF'));
    const ask = fakeAsk(dir);
    const run = runScript([BRIDGE, '--dir', join(dir, 'skill'), '--ask', ask, '--invocation', 'my helper'], home);
    expect(run.out).not.toContain('First, sign in to Amazon.');
    expect(run.out).toContain('Using the Amazon sign-in already saved on this computer (profile "default", Vendor ID M1ABCDEF).');
    expect(run.out).toContain('For another account, run this with --profile and a new name.');
    expect(run.out).toContain('Pair it: say "Alexa, open my helper"');
    expect(run.out).toContain('Set SKILL_NAME on the bridge to "my helper" as well');
    expect(run.status).toBe(0);
    expect(calls(dir).map((call) => call.args)).toEqual([['deploy', '--profile', 'default']]);
  });

  it.skipIf(cannotRun)('asks for the sign-in again after one that stopped before the developer account was found', () => {
    const dir = join(temp, 'no-vendor');
    const home = join(dir, 'home');
    const skill = join(dir, 'skill');
    mkdirSync(home, { recursive: true });
    const ask = fakeAsk(dir, { registerLater: true });

    const first = runScript([BRIDGE, '--dir', skill, '--ask', ask], home);
    expect(first.out).toContain('The sign-in did not finish');
    expect(first.out).toContain('finish the short registration, and run this again');
    expect(first.status).toBe(1);
    expect(calls(dir).map((call) => call.args[0])).toEqual(['configure']);
    // Amazon's tool has kept the token, which alone must not count as signed in.
    expect(json(join(home, '.ask', 'cli_config')).profiles.default.token).toBeDefined();

    const second = runScript([BRIDGE, '--dir', skill, '--ask', ask], home);
    expect(second.out).toContain('First, sign in to Amazon.');
    expect(second.out).toContain(`Your skill's ID is ${SKILL_ID}`);
    expect(second.status).toBe(0);
    expect(calls(dir).map((call) => call.args[0])).toEqual(['configure', 'configure', 'deploy']);
  });

  it.skipIf(cannotRun)('keeps the profile a skill was made with, so that a later plain run does not make a second one', () => {
    const dir = join(temp, 'profile');
    const home = join(dir, 'home');
    const skill = join(dir, 'skill');
    mkdirSync(home, { recursive: true });
    const ask = fakeAsk(dir);

    const first = runScript([BRIDGE, '--dir', skill, '--ask', ask, '--profile', 'echo'], home);
    expect(first.out).not.toContain('Kept from the last run');
    expect(first.out).toContain(`Your skill's ID is ${SKILL_ID}`);
    // The plain command, as the guide and the script give it for updates.
    const plain = runScript([BRIDGE, '--dir', skill, '--ask', ask], home);
    expect(plain.out).toContain('Kept from the last run: the profile "echo" (--profile changes it).');
    expect(plain.out).toContain(`Now bringing your skill ${SKILL_ID} up to date.`);
    expect(plain.out).not.toContain('Now creating the skill');
    expect(plain.status).toBe(0);
    const more = runScript([BRIDGE, '--dir', skill, '--ask', ask, '--invocation', 'garage helper', '--proactive'], home);
    expect(more.out).toContain('Kept from the last run: the profile "echo" (--profile changes it).');
    expect(runScript([BRIDGE, '--dir', skill, '--ask', ask], home).out).toContain(
      'Kept from the last run: the profile "echo" (--profile changes it), the name "garage helper" (--invocation changes it), and the notification add-on (--no-proactive takes it off).',
    );
    expect(calls(dir).map((call) => call.args)).toEqual([
      ['configure', '--profile', 'echo'],
      ['deploy', '--profile', 'echo'],
      ['deploy', '--profile', 'echo'],
      ['deploy', '--profile', 'echo'],
      ['deploy', '--profile', 'echo'],
    ]);
    expect(Object.keys(json(join(skill, 'ask-resources.json')).profiles)).toEqual(['echo']);
    // The hint for doing the last step by hand names it too.
    expect(runScript([BRIDGE, '--dir', skill, '--ask', ask, '--package-only'], home).out).toContain('&& ask deploy --profile echo\n');

    // Saying the usual profile is a choice like any other, and is kept in turn.
    const back = runScript([BRIDGE, '--dir', skill, '--ask', ask, '--profile', 'default'], home);
    expect(back.out).toContain('First, sign in to Amazon.');
    expect(back.out).toContain('Now creating the skill');
    const after = runScript([BRIDGE, '--dir', skill, '--ask', ask], home);
    expect(after.out).not.toContain('the profile');
    expect(calls(dir).slice(5).map((call) => call.args)).toEqual([
      ['configure', '--profile', 'default'],
      ['deploy', '--profile', 'default'],
      ['deploy', '--profile', 'default'],
    ]);
  });

  it.skipIf(cannotRun)('does not go on when Amazon\'s tool ends the sign-in without one saved', () => {
    const dir = join(temp, 'no-sign-in');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const ask = join(dir, 'quiet-ask.mjs');
    writeFileSync(ask, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n`);
    chmodSync(ask, 0o755);
    const run = runScript([BRIDGE, '--dir', join(dir, 'skill'), '--ask', ask], home);
    expect(run.out).toContain('The sign-in did not finish');
    expect(run.status).toBe(1);
    expect(calls(dir).map((call) => call.args[0])).toEqual(['configure']);
  });

  it.skipIf(tempInRepository)('reads ~ as the home folder, whatever that folder is called', () => {
    const home = join(temp, 'ho$&me $1');
    mkdirSync(home);
    const run = runScript([BRIDGE, '--dir', '~/skill', '--package-only'], home);
    expect(run.out).toContain(`Skill package written to ${join(home, 'skill')},`);
    expect(run.status).toBe(0);
    expect(existsSync(join(home, 'skill', 'ask-resources.json'))).toBe(true);
  });

  it.skipIf(cannotRun)('signs in by link when asked to, and says so when Amazon\'s tool fails', () => {
    const dir = join(temp, 'fail');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const ask = fakeAsk(dir, { deployStatus: 3 });
    const run = runScript([BRIDGE, '--dir', join(dir, 'skill'), '--ask', ask, '--no-browser', '--profile', 'work'], home);
    expect(calls(dir).map((call) => call.args)).toEqual([
      ['configure', '--profile', 'work', '--no-browser'],
      ['deploy', '--profile', 'work'],
    ]);
    expect(run.out).toContain('Open the link below in a browser');
    expect(run.out).toContain("Amazon's tool stopped with an error");
    expect(run.out).toContain(`This folder belongs to the skill ${SKILL_ID}, and running this again continues with it.`);
    expect(run.out).toContain(`delete ${join(dir, 'skill', '.ask')} and run this again to make a new one`);
    // The way back in names the profile this run used.
    expect(run.out).toContain(`sign in again with: ${commandLine([ask, 'configure', '--profile', 'work'])}`);
    expect(run.out).not.toContain('Done.');
    expect(run.status).toBe(1);
  });

  it.skipIf(cannotRun)('warns of a half-made skill when Amazon\'s tool fails before it has noted an ID', () => {
    const dir = join(temp, 'fail-early');
    const home = join(dir, 'home');
    mkdirSync(join(home, '.ask'), { recursive: true });
    writeFileSync(join(home, '.ask', 'cli_config'), signIn('M1'));
    const ask = join(dir, 'failing-ask.mjs');
    writeFileSync(ask, '#!/usr/bin/env node\nprocess.exit(process.argv[2] === "deploy" ? 1 : 0);\n');
    chmodSync(ask, 0o755);
    const run = runScript([BRIDGE, '--dir', join(dir, 'skill'), '--ask', ask], home);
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
    const inRepo = runScript([BRIDGE, '--dir', join(repo, 'skill'), '--ask', ask], home);
    expect(inRepo.out).toMatch(/is inside the repository at .*choose a folder outside it/);
    expect(inRepo.status).toBe(1);
    expect(existsSync(join(repo, 'skill'))).toBe(false);

    const profile = runScript([BRIDGE, '--dir', join(dir, 'skill'), '--ask', ask, '--profile', 'a b'], home);
    expect(profile.out).toContain('cannot be a profile name');
    expect(profile.status).toBe(1);
    expect(existsSync(join(dir, 'skill'))).toBe(false);

    const only = runScript([BRIDGE, '--dir', join(dir, 'skill'), '--ask', ask, '--package-only'], home);
    expect(only.out).toContain(`To create the skill from it: cd "${join(dir, 'skill')}" && ask deploy\n`);
    expect(only.status).toBe(0);
    expect(existsSync(join(dir, 'skill', 'ask-resources.json'))).toBe(true);
    // A package written for a named profile is deployed with that name, or Amazon's tool finds nothing.
    const named = runScript([BRIDGE, '--dir', join(dir, 'named'), '--ask', ask, '--package-only', '--profile', 'work'], home);
    expect(named.out).toContain(`cd "${join(dir, 'named')}" && ask deploy --profile work\n`);
    expect(Object.keys(json(join(dir, 'named', 'ask-resources.json')).profiles)).toEqual(['work']);

    const nothing = runScript([], home);
    expect(nothing.out).toContain('node alexa/deploy-skill.mjs https://YOUR-BRIDGE');
    expect(nothing.status).toBe(1);
  });

  it.skipIf(windows)('runs when it is started through a linked folder', () => {
    const home = join(temp, 'link-home');
    mkdirSync(home);
    const link = join(temp, 'project-link');
    symlinkSync(root, link);
    const help = runNode(join(link, 'alexa', 'deploy-skill.mjs'), ['--help'], home);
    expect(help.out).toContain('node alexa/deploy-skill.mjs https://YOUR-BRIDGE');
    expect(help.status).toBe(0);
    const builder = runNode(join(link, 'alexa', 'build-model.mjs'), ['--help'], home);
    expect(builder.out).toContain('node alexa/build-model.mjs --check');
    expect(builder.status).toBe(0);
  });

  it('writes a hand-made package with an address in it only outside a repository', () => {
    const builder = join(root, 'alexa', 'build-model.mjs');
    const home = join(temp, 'builder-home');
    mkdirSync(home);
    const repo = join(temp, 'builder-repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const inside = runNode(builder, ['--package', '--endpoint', `${BRIDGE}/alexa`, '--out', join(repo, 'package')], home);
    expect(inside.out).toMatch(/is inside the repository at .*add --out and a folder outside the repository/);
    expect(inside.status).toBe(1);
    expect(existsSync(join(repo, 'package'))).toBe(false);
    // Without an address there is nothing in it to keep out of git.
    const placeholder = runNode(builder, ['--package', '--out', join(repo, 'placeholder')], home);
    expect(placeholder.out).toContain('pass --endpoint, and --out with a folder outside any repository');
    expect(placeholder.status).toBe(0);
    if (tempInRepository) return;
    const outside = join(temp, 'builder out');
    const made = runNode(builder, ['--package', '--endpoint', `${BRIDGE}/alexa`, '--out', outside], home);
    expect(made.out).toContain(`To create the skill from it: cd "${outside}" && ask deploy`);
    expect(made.status).toBe(0);
    expect(manifestOf(outside).apis.custom.endpoint.uri).toBe(`${BRIDGE}/alexa`);
  });
});
