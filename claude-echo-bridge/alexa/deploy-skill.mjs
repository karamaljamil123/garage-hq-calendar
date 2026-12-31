#!/usr/bin/env node
/**
 * Creates or updates your Alexa skill from the files here, through Amazon's own command-line tool
 * (the ASK CLI), so nothing has to be pasted into the developer console.
 *
 *   node alexa/deploy-skill.mjs https://YOUR-BRIDGE
 *
 * The first time, a browser window opens for you to sign in to Amazon. The tool keeps that sign-in in
 * your home folder (~/.ask), not here; delete that folder to sign out. The skill is created in the
 * development stage, its voice model is built for every kind of English the bridge knows, and testing
 * is switched on. Run the same command again after an update to bring the skill up to date: the name
 * and the add-on you chose before are kept until you change them.
 *
 * Options
 *   --dir <folder>            where the skill package and the note of which skill is yours are kept
 *                             (default ~/claude-bridge-skill; it has to be outside any repository)
 *   --invocation "my helper"  the name you say after "Alexa, open" (default "claude bridge")
 *   --proactive               add the notification-ring add-on (--no-proactive takes it off again)
 *   --profile <name>          the ASK CLI profile to use (default "default"); a new name signs in anew
 *   --no-browser              sign in by opening a link yourself, on a computer without a browser
 *   --ask <program>           the ASK CLI to run (default: "ask" if it is installed, otherwise npx)
 *   --package-only            write the package and stop, without contacting Amazon
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFiles, buildModel, folderPath, readSources, repositoryAround, startedAs, validateEndpoint, validateModel } from './build-model.mjs';

export { repositoryAround };

/** The ASK CLI release this was written against; npx fetches it when "ask" is not installed. */
export const ASK_CLI = 'ask-cli@2.30.7';
const CONSOLE = 'https://developer.amazon.com/alexa/console/ask';
const WINDOWS = process.platform === 'win32';

/** The address Alexa calls, from whatever form of the bridge's address was given. */
export function bridgeEndpoint(address) {
  const example = 'https://claude-echo-bridge.YOUR-NAME.workers.dev';
  let url;
  try {
    url = new URL(String(address).trim());
  } catch {
    throw new Error(`"${address}" is not a web address. Give your bridge's address, like ${example}`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  if ((path !== '' && path !== '/alexa') || url.search || url.hash || url.username || url.password) {
    throw new Error(`Give the bridge's address only, like ${example}. Leave out your token and everything else after the address: Amazon never needs it.`);
  }
  const endpoint = `${url.origin}/alexa`;
  const problems = validateEndpoint(endpoint);
  if (problems.length) throw new Error(problems.join(' '));
  return endpoint;
}

/**
 * The sign-in the ASK CLI holds under this profile name, once it is complete. The tool saves the
 * token before it looks up the developer account, so a token without a Vendor ID is a sign-in that
 * stopped halfway (an Amazon account not yet registered as a developer) and has to be done again.
 */
export function savedSignIn(profile, home = homedir()) {
  try {
    const saved = JSON.parse(readFileSync(join(home, '.ask', 'cli_config'), 'utf8'))?.profiles?.[profile];
    return saved?.token && saved?.vendor_id ? { vendorId: String(saved.vendor_id) } : null;
  } catch {
    return null;
  }
}

/** Whether the ASK CLI already holds a complete sign-in under this profile name. */
export const signedIn = (profile, home = homedir()) => Boolean(savedSignIn(profile, home));

/** The skill the ASK CLI created from this folder, once it has. */
export function deployedSkillId(folder, profile) {
  try {
    const states = JSON.parse(readFileSync(join(folder, '.ask', 'ask-states.json'), 'utf8'));
    return states?.profiles?.[profile]?.skillId || null;
  } catch {
    return null;
  }
}

/**
 * What the package in this folder was last written with. A later run keeps these unless it is told
 * otherwise, so that bringing the skill up to date does not quietly undo an earlier choice.
 */
export function lastSettings(folder) {
  const settings = {};
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  try {
    const { manifest } = read(join(folder, 'skill-package', 'skill.json'));
    settings.proactive = Boolean(manifest.events || manifest.permissions?.length);
  } catch {
    // No package here yet.
  }
  try {
    const models = join(folder, 'skill-package', 'interactionModels', 'custom');
    const [first] = readdirSync(models).filter((name) => name.endsWith('.json')).sort();
    const name = read(join(models, first)).interactionModel.languageModel.invocationName;
    if (typeof name === 'string' && name.trim()) settings.invocationName = name.trim().toLowerCase();
  } catch {
    // No package here yet.
  }
  return settings;
}

/** Writes the skill package into the folder and returns the files it wrote. */
export function writePackage(folder, options) {
  const sources = readSources();
  const model = buildModel(sources, options);
  const problems = validateModel(model, { freeTextSlotType: sources.source.freeTextSlotType });
  if (problems.length) throw new Error(`The Alexa model breaks a rule: ${problems.join(' ')}`);
  const files = buildFiles(sources, { ...options, package: true }).filter(([path]) => !path.startsWith('models/'));
  for (const [path, contents] of files) {
    const full = join(folder, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }
  return files.map(([path]) => path);
}

/**
 * @param {string[]} argv
 * @returns {{ profile: string, browser: boolean, packageOnly: boolean, proactive?: boolean, invocationName?: string, address?: string, dir?: string, ask?: string, help?: boolean }}
 */
export function parseArgs(argv) {
  // proactive stays undefined when the run says nothing about it: then the folder's last choice holds.
  const options = { profile: 'default', browser: true, packageOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[(i += 1)];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--dir') options.dir = value();
    else if (arg === '--invocation') options.invocationName = value();
    else if (arg === '--proactive') options.proactive = true;
    else if (arg === '--no-proactive') options.proactive = false;
    else if (arg === '--profile') options.profile = value();
    else if (arg === '--no-browser') options.browser = false;
    else if (arg === '--ask') options.ask = value();
    else if (arg === '--package-only') options.packageOnly = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}. Try --help.`);
    else if (options.address === undefined) options.address = arg;
    else throw new Error(`One address is enough; "${arg}" is one too many.`);
  }
  // The ASK CLI's own rule for a profile name. It is also passed on a command line.
  if (!/^[A-Za-z0-9_-]+$/.test(options.profile)) {
    throw new Error(`"${options.profile}" cannot be a profile name: use letters, digits, - and _ only.`);
  }
  return options;
}

/** A program and its values as one command line, with quotes around a part that needs them. */
export function commandLine(parts) {
  return parts.map((part) => (/[\s&()^|<>,;=]/.test(part) ? `"${part}"` : part)).join(' ');
}

function start(program, args, options) {
  // On Windows "ask" and "npx" are .cmd files, which only the shell can start, and the shell takes
  // one command line: values handed over one by one would be joined without quotes.
  return WINDOWS ? spawnSync(commandLine([program, ...args]), { ...options, shell: true }) : spawnSync(program, args, options);
}

/** An installed ASK CLI of the current generation, or the pinned release through npx. */
function askProgram(option) {
  if (option) return [option];
  const installed = start('ask', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return installed.status === 0 && /^2\./.test(String(installed.stdout).trim()) ? ['ask'] : ['npx', '--yes', ASK_CLI];
}

function run([program, ...first], args, cwd) {
  const done = start(program, [...first, ...args], { cwd, stdio: 'inherit' });
  if (done.error) throw new Error(`Could not start "${program}": ${done.error.message}`);
  return done.status ?? 1;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.address) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
    if (!options.help) process.exitCode = 1;
    return;
  }
  const endpoint = bridgeEndpoint(options.address);
  const folder = folderPath(options.dir ?? join(homedir(), 'claude-bridge-skill'));
  const repository = repositoryAround(folder);
  if (repository) {
    throw new Error(`${folder} is inside the repository at ${repository}. The package holds your bridge's address, so choose a folder outside it with --dir.`);
  }
  const { profile } = options;
  const sources = readSources();
  const usualName = sources.source.invocationName.trim().toLowerCase();
  const last = lastSettings(folder);
  const settings = {
    endpoint,
    askProfile: profile,
    proactive: options.proactive ?? last.proactive ?? false,
    invocationName: options.invocationName ?? last.invocationName,
  };
  const kept = [];
  if (options.invocationName === undefined && last.invocationName && last.invocationName !== usualName) {
    kept.push(`the name "${last.invocationName}" (--invocation changes it)`);
  }
  if (options.proactive === undefined && last.proactive) kept.push('the notification add-on (--no-proactive takes it off)');
  writePackage(folder, settings);
  console.log(`Skill package written to ${folder}, for the bridge at ${endpoint}`);
  if (kept.length) console.log(`Kept from the last run: ${kept.join(', and ')}.`);
  const profileFlag = profile === 'default' ? [] : ['--profile', profile];
  if (options.packageOnly) {
    console.log(`To create the skill from it: cd "${folder}" && ${commandLine(['ask', 'deploy', ...profileFlag])}`);
    return;
  }

  const ask = askProgram(options.ask);
  const before = deployedSkillId(folder, profile);
  const saved = savedSignIn(profile);
  if (!saved) {
    console.log('\nFirst, sign in to Amazon.');
    console.log(options.browser
      ? 'A browser window opens. Sign in with the Amazon account your Echo uses and select Allow.'
      : 'Open the link below in a browser, sign in with the Amazon account your Echo uses, select Allow, and enter the code it shows here.');
    console.log('When the tool asks about linking an AWS account, answer n: this skill needs none.\n');
    const status = run(ask, ['configure', '--profile', profile, ...(options.browser ? [] : ['--no-browser'])], folder);
    if (status !== 0 || !signedIn(profile)) {
      throw new Error(`The sign-in did not finish; what went wrong is shown above. If it says there is no Vendor ID, that Amazon account is not a developer account yet: open ${CONSOLE} once, finish the short registration, and run this again.`);
    }
  } else if (!before) {
    // Nobody is asked to sign in here, so this is the only place that can say whose skill it becomes.
    console.log(`\nUsing the Amazon sign-in already saved on this computer (profile "${profile}", Vendor ID ${saved.vendorId}).`);
    console.log("The skill reaches your Echo only if that is the Echo's Amazon account. For another account, run this with --profile and a new name.");
  }

  console.log(before
    ? `\nNow bringing your skill ${before} up to date. A changed voice model takes Amazon a few minutes to build.\n`
    : '\nNow creating the skill. Amazon takes a few minutes to build the voice model.\n');
  const status = run(ask, ['deploy', '--profile', profile], folder);
  const skillId = deployedSkillId(folder, profile);
  if (status !== 0) {
    // Amazon's tool notes the ID only after a run that went through, so a skill it made before the
    // error would be made a second time by the next run.
    const next = skillId
      ? ` This folder belongs to the skill ${skillId}, and running this again continues with it. If Amazon says that skill no longer exists, delete ${join(folder, '.ask')} and run this again to make a new one.`
      : ` If a skill named Claude Bridge now shows at ${CONSOLE}, Amazon made it before the error: delete it there before you run this again, or you end up with two.`;
    throw new Error(`Amazon's tool stopped with an error (see above).${next} If it speaks of a sign-in or a token, run "${commandLine([...ask, 'configure', '--profile', profile])}" and try again.`);
  }
  if (!skillId) throw new Error(`Amazon's tool finished, but left no skill ID in ${join(folder, '.ask', 'ask-states.json')}. Check ${CONSOLE} for the skill.`);

  const { invocationName } = buildModel(sources, settings).interactionModel.languageModel;
  if (before === skillId) {
    console.log(`\nDone. Your skill ${skillId} is up to date. You open it with "Alexa, open ${invocationName}".`);
    if (options.invocationName) console.log(`If that name is new, set SKILL_NAME on the bridge to "${invocationName}" as well.`);
    return;
  }
  console.log(`\nDone. Your skill's ID is ${skillId}`);
  console.log(`Pair it: say "Alexa, open ${invocationName}", then the six digits your dashboard shows.`);
  console.log('Or set ALEXA_SKILL_ID to that ID on the bridge; then no code is needed.');
  if (invocationName !== usualName) console.log(`Set SKILL_NAME on the bridge to "${invocationName}" as well, so that the bridge and your Claudes use the same name.`);
  console.log('After an update of the bridge, run this command again to bring the skill up to date.');
}

if (startedAs(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`\n${err.message}`);
    process.exit(1);
  }
}
