#!/usr/bin/env node
/**
 * Builds what the Alexa developer console needs from alexa/intents.json and alexa/leads.json,
 * and checks it against Amazon's rules before anything is written.
 *
 *   node alexa/build-model.mjs                 write alexa/models/<locale>.json (paste one into the console)
 *   node alexa/build-model.mjs --check         change nothing; fail if a rule is broken or a file is out of date
 *
 * Options
 *   --invocation "my helper"     use a different wake phrase than "claude bridge"
 *   --package                    also write a skill package for the ASK CLI: skill.json, the models and
 *                                ask-resources.json. "ask deploy" in that folder creates the skill.
 *                                (alexa/deploy-skill.mjs does both steps in one go.)
 *   --endpoint https://…/alexa   the bridge address to put in the skill package
 *   --proactive                  add the notification-ring add-on to the skill package
 *   --out <folder>               write somewhere else. A package with your address in it is only written
 *                                outside a repository, so --package with --endpoint needs this.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLACEHOLDER_ENDPOINT = 'https://YOUR-BRIDGE.workers.dev/alexa';

/**
 * The repository a folder is in, if any, looked up where the folder really is: a path can lead into a
 * repository through a link. A skill package holds the bridge's address, so it stays out of git.
 */
export function repositoryAround(folder) {
  let real = resolve(folder);
  const notMadeYet = [];
  while (!existsSync(real) && dirname(real) !== real) {
    notMadeYet.unshift(basename(real));
    real = dirname(real);
  }
  try {
    real = realpathSync(real);
  } catch {
    // Not readable: go by the path as it was written.
  }
  for (let at = join(real, ...notMadeYet); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at;
    if (dirname(at) === at) return null;
  }
}

/** Whether Node was started with the file at this module address, also when reached through a link. */
export function startedAs(moduleUrl, script = process.argv[1]) {
  if (!script) return false;
  // Where the real location cannot be read, the path as written has to do.
  const real = (path) => {
    try {
      return realpathSync.native(path);
    } catch {
      return resolve(path);
    }
  };
  return real(script) === real(fileURLToPath(moduleUrl));
}

/** A folder as typed, with a leading ~ read as the home folder even where the shell does not. */
export const folderPath = (typed) => resolve(typed.replace(/^~(?=$|[\\/])/, () => homedir()));

export function readSources(dir = HERE) {
  return {
    source: JSON.parse(readFileSync(join(dir, 'intents.json'), 'utf8')),
    leads: JSON.parse(readFileSync(join(dir, 'leads.json'), 'utf8')).leads,
  };
}

const promptId = (intent, slot) => `Elicit.Intent-${intent}.IntentSlot-${slot}`;

/** The interaction model, in the shape the developer console's JSON Editor accepts. */
export function buildModel({ source, leads }, options = {}) {
  const freeText = source.freeTextSlotType;
  const intents = source.intents.map((intent) => {
    const out = { name: intent.name };
    if (intent.slots?.length) {
      out.slots = intent.slots.map((slot) => ({
        name: slot.name,
        type: slot.type,
        // A slot Alexa collects on its own turn may be answered with nothing but the slot.
        ...(slot.elicit ? { samples: [`{${slot.name}}`] } : {}),
      }));
    }
    out.samples = [...(intent.samples ?? [])];
    return out;
  });
  for (const lead of leads) {
    intents.push({
      name: lead.intent,
      slots: [{ name: 'query', type: freeText }],
      samples: [`${lead.phrase} {query}`],
    });
  }

  const elicited = source.intents.filter((intent) => intent.slots?.some((slot) => slot.elicit));
  return {
    interactionModel: {
      languageModel: {
        invocationName: (options.invocationName ?? source.invocationName).trim().toLowerCase(),
        modelConfiguration: { fallbackIntentSensitivity: { level: 'LOW' } },
        intents,
        types: source.types.map((type) => ({
          name: type.name,
          values: type.values.map((v) => ({ id: v.id, name: { value: v.value, synonyms: [...(v.synonyms ?? [])] } })),
        })),
      },
      dialog: {
        intents: elicited.map((intent) => ({
          name: intent.name,
          confirmationRequired: false,
          prompts: {},
          slots: intent.slots.map((slot) => ({
            name: slot.name,
            type: slot.type,
            confirmationRequired: false,
            elicitationRequired: Boolean(slot.elicit),
            prompts: slot.elicit ? { elicitation: promptId(intent.name, slot.name) } : {},
          })),
        })),
        // The bridge runs the conversation itself (Dialog.ElicitSlot); Alexa must not take over.
        delegationStrategy: 'SKILL_RESPONSE',
      },
      prompts: elicited.flatMap((intent) =>
        intent.slots
          .filter((slot) => slot.elicit)
          .map((slot) => ({
            id: promptId(intent.name, slot.name),
            variations: [{ type: 'PlainText', value: slot.prompt ?? 'Go ahead.' }],
          })),
      ),
    },
  };
}

const LAUNCH_WORDS = ['launch', 'ask', 'tell', 'load', 'begin', 'enable', 'open', 'start', 'run', 'resume', 'play', 'use', 'talk'];
const CONNECTING_WORDS = ['to', 'from', 'in', 'using', 'with', 'about', 'for', 'that', 'by', 'if', 'and', 'whether'];
const RESERVED_WORDS = ['alexa', 'amazon', 'echo', 'computer', 'skill', 'app'];
/** Phrases Amazon's own intents already answer to; a custom intent must not claim them. */
const BUILT_IN_PHRASES = ['stop', 'cancel', 'help', 'yes', 'no', 'repeat', 'start over', 'never mind', 'exit', 'quit', 'go home'];
const SAMPLE_CHARS = /^[a-z' .-]+$/;
const REQUIRED_BUILT_INS = ['AMAZON.CancelIntent', 'AMAZON.HelpIntent', 'AMAZON.StopIntent', 'AMAZON.NavigateHomeIntent'];

/** Returns every rule the model breaks, as plain sentences. An empty list means it is good to upload. */
export function validateModel(model, { freeTextSlotType = 'AMAZON.SearchQuery' } = {}) {
  const problems = [];
  const { languageModel, dialog, prompts } = model.interactionModel;

  const invocation = languageModel.invocationName;
  const words = invocation.split(' ');
  if (!/^[a-z][a-z' .]*$/.test(invocation) || /\s{2,}/.test(invocation)) {
    problems.push(`Invocation name "${invocation}" may only use lowercase letters, single spaces, apostrophes and periods.`);
  }
  if (words.length < 2) problems.push(`Invocation name "${invocation}" needs at least two words.`);
  if (invocation.length < 2 || invocation.length > 50) problems.push(`Invocation name "${invocation}" must be 2 to 50 characters.`);
  for (const word of words) {
    if (RESERVED_WORDS.includes(word)) problems.push(`Invocation name must not contain "${word}".`);
    if (LAUNCH_WORDS.includes(word)) problems.push(`Invocation name must not contain the launch word "${word}".`);
    if (CONNECTING_WORDS.includes(word)) problems.push(`Invocation name must not contain the connecting word "${word}".`);
  }

  const typeNames = new Set(languageModel.types.map((t) => t.name));
  for (const type of languageModel.types) {
    const seen = new Map();
    for (const value of type.values) {
      for (const text of [value.name.value, ...value.name.synonyms]) {
        if (!SAMPLE_CHARS.test(text)) problems.push(`Type ${type.name}: "${text}" has characters Alexa does not accept.`);
        if (seen.has(text) && seen.get(text) !== value.id) problems.push(`Type ${type.name}: "${text}" is listed under both ${seen.get(text)} and ${value.id}.`);
        seen.set(text, value.id);
      }
    }
    if (new Set(type.values.map((v) => v.id)).size !== type.values.length) problems.push(`Type ${type.name} has two values with the same id.`);
  }

  const names = new Set();
  const owner = new Map();
  for (const intent of languageModel.intents) {
    const builtIn = intent.name.startsWith('AMAZON.');
    if (names.has(intent.name)) problems.push(`Intent ${intent.name} is defined twice.`);
    names.add(intent.name);
    if (!/^(AMAZON\.)?[A-Za-z_]+$/.test(intent.name)) problems.push(`Intent name ${intent.name} may only use letters and underscores.`);

    const slots = intent.slots ?? [];
    const slotNames = new Set(slots.map((s) => s.name));
    const freeSlots = slots.filter((s) => s.type === freeTextSlotType);
    if (freeSlots.length > 1) problems.push(`Intent ${intent.name} has more than one ${freeTextSlotType} slot.`);
    for (const slot of slots) {
      if (!/^[A-Za-z_]+$/.test(slot.name)) problems.push(`Slot name ${intent.name}.${slot.name} may only use letters and underscores.`);
      if (!slot.type.startsWith('AMAZON.') && !typeNames.has(slot.type)) problems.push(`Slot ${intent.name}.${slot.name} uses the unknown type ${slot.type}.`);
    }
    if (!builtIn && !intent.samples.length) problems.push(`Intent ${intent.name} has no sample phrases.`);

    const used = new Set();
    for (const sample of intent.samples) {
      const where = `${intent.name}: "${sample}"`;
      const referenced = [...sample.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
      const carrier = sample.replace(/\{[^}]*\}/g, ' ').replace(/\s+/g, ' ').trim();
      if (sample !== sample.trim() || /\s{2,}/.test(sample)) problems.push(`${where} has stray spaces.`);
      if (carrier && !SAMPLE_CHARS.test(carrier)) problems.push(`${where} may only use lowercase letters, apostrophes, periods and hyphens (spell out numbers).`);
      for (const name of referenced) {
        if (!slotNames.has(name)) problems.push(`${where} uses a slot the intent does not have.`);
        used.add(name);
      }
      if (referenced.some((name) => freeSlots.some((s) => s.name === name))) {
        if (referenced.length > 1) problems.push(`${where} mixes a ${freeTextSlotType} slot with another slot.`);
        if (!carrier) problems.push(`${where} needs words around the ${freeTextSlotType} slot.`);
      }
      const key = sample.replace(/\{[^}]*\}/g, '{}');
      if (owner.has(key)) problems.push(`"${sample}" is a sample for both ${owner.get(key)} and ${intent.name}.`);
      owner.set(key, intent.name);
      if (!builtIn && BUILT_IN_PHRASES.includes(sample)) problems.push(`${where} belongs to one of Amazon's built-in intents.`);
    }
    for (const slot of slots) {
      if (!used.has(slot.name) && !slot.samples?.length) problems.push(`Slot ${intent.name}.${slot.name} is never used in a sample.`);
    }
  }
  for (const required of REQUIRED_BUILT_INS) {
    if (!names.has(required)) problems.push(`The model must include ${required}.`);
  }

  const promptIds = new Set(prompts.map((p) => p.id));
  if (!['ALWAYS', 'SKILL_RESPONSE'].includes(dialog.delegationStrategy)) problems.push('dialog.delegationStrategy must be ALWAYS or SKILL_RESPONSE.');
  for (const intent of dialog.intents) {
    const modelIntent = languageModel.intents.find((i) => i.name === intent.name);
    if (!modelIntent) problems.push(`The dialog refers to the unknown intent ${intent.name}.`);
    for (const slot of intent.slots) {
      const modelSlot = modelIntent?.slots?.find((s) => s.name === slot.name);
      if (!modelSlot) problems.push(`The dialog refers to the unknown slot ${intent.name}.${slot.name}.`);
      else if (modelSlot.type !== slot.type) problems.push(`The dialog and the intent disagree on the type of ${intent.name}.${slot.name}.`);
      if (slot.elicitationRequired) {
        if (!slot.prompts.elicitation || !promptIds.has(slot.prompts.elicitation)) problems.push(`${intent.name}.${slot.name} is collected by Alexa but has no prompt.`);
        if (!modelSlot?.samples?.length) problems.push(`${intent.name}.${slot.name} is collected by Alexa but has no slot samples.`);
      }
    }
  }
  for (const prompt of prompts) {
    if (!prompt.variations.length || prompt.variations.some((v) => !v.value.trim())) problems.push(`Prompt ${prompt.id} is empty.`);
  }
  return problems;
}

/** The skill manifest for people who set the skill up with the ASK CLI instead of the console. */
export function buildManifest({ locales, endpoint = PLACEHOLDER_ENDPOINT, proactive = false, invocationName = 'claude bridge' }) {
  const uri = endpoint.trim();
  // A workers.dev address is covered by Cloudflare's wildcard certificate; a custom domain has its own.
  const sslCertificateType = /\.workers\.dev(\/|$)/.test(uri) ? 'Wildcard' : 'Trusted';
  const listing = {
    name: 'Claude Bridge',
    summary: 'Talk to Claude, and hear from your Claude sessions.',
    description:
      'A private bridge between this Echo and your own Claude sessions. Ask Claude anything out loud, hear the messages your Claude sessions leave for you, answer their questions, and leave voice notes for them. Private use only; not for the skill store.',
    examplePhrases: [`Alexa, open ${invocationName}`, `Alexa, ask ${invocationName} to read my messages`, `Alexa, ask ${invocationName} what is the tallest mountain`],
  };
  // The same few fields as the skill Amazon's own tool starts a project with. There is no
  // privacyAndCompliance part on purpose: those are declarations only the owner can make, and
  // Amazon asks for them when a skill is submitted for publication, which this one never is.
  const manifest = {
    manifestVersion: '1.0',
    publishingInformation: {
      locales: Object.fromEntries(locales.map((locale) => [locale, listing])),
      isAvailableWorldwide: true,
      distributionCountries: [],
      category: 'ORGANIZERS_AND_ASSISTANTS',
      testingInstructions: 'Private skill kept in development. Not submitted for certification.',
    },
    apis: { custom: { endpoint: { uri, sslCertificateType }, interfaces: [] } },
  };
  if (proactive) {
    manifest.permissions = [{ name: 'alexa::devices:all:notifications:write' }];
    manifest.events = {
      endpoint: { uri, sslCertificateType },
      publications: [{ eventName: 'AMAZON.MessageAlert.Activated' }],
      subscriptions: [{ eventName: 'SKILL_PROACTIVE_SUBSCRIPTION_CHANGED' }],
    };
  }
  return { manifest };
}

export function validateEndpoint(endpoint) {
  if (endpoint === PLACEHOLDER_ENDPOINT) return [];
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return [`"${endpoint}" is not a web address.`];
  }
  const problems = [];
  if (url.protocol !== 'https:') problems.push('The endpoint must start with https://');
  if (url.port && url.port !== '443') problems.push('Alexa only calls port 443.');
  if (url.pathname !== '/alexa') problems.push('The endpoint must end in /alexa (the page that answers the Echo).');
  if (url.search || url.hash) problems.push('The endpoint must not carry your bridge token or any other query. Alexa requests are checked by signature instead.');
  return problems;
}

const pretty = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Every file the builder produces, as [relative path, contents]. */
export function buildFiles(sources, options = {}) {
  const locales = sources.source.locales;
  const model = pretty(buildModel(sources, options));
  const models = locales.map((locale) => [`models/${locale}.json`, model]);
  if (!options.package) return models;
  const manifest = pretty(
    buildManifest({
      locales,
      endpoint: options.endpoint,
      proactive: options.proactive,
      invocationName: (options.invocationName ?? sources.source.invocationName).trim().toLowerCase(),
    }),
  );
  return [
    ...models,
    ...packageFiles({ locales, manifest, model, askProfile: options.askProfile }),
  ];
}

/** What "ask deploy" reads: where the package is, the manifest, and one model per language. */
function packageFiles({ locales, manifest, model, askProfile = 'default' }) {
  const resources = pretty({
    askcliResourcesVersion: '2020-03-31',
    profiles: { [askProfile]: { skillMetadata: { src: './skill-package' } } },
  });
  return [
    ['ask-resources.json', resources],
    ['skill-package/skill.json', manifest],
    ...locales.map((locale) => [`skill-package/interactionModels/custom/${locale}.json`, model]),
  ];
}

function parseArgs(argv) {
  const options = { check: false, proactive: false, package: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[(i += 1)];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === '--check') options.check = true;
    else if (arg === '--proactive') options.proactive = true;
    else if (arg === '--package') options.package = true;
    else if (arg === '--invocation') options.invocationName = value();
    else if (arg === '--endpoint') options.endpoint = value();
    else if (arg === '--out') options.out = value();
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option ${arg}. Try --help.`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
    return;
  }
  const sources = readSources();
  const model = buildModel(sources, options);
  const problems = [
    ...validateModel(model, { freeTextSlotType: sources.source.freeTextSlotType }),
    ...validateEndpoint(options.endpoint ?? PLACEHOLDER_ENDPOINT),
  ];
  if (problems.length) {
    console.error(`The Alexa model breaks ${problems.length} rule${problems.length === 1 ? '' : 's'}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  const outDir = options.out ? folderPath(options.out) : HERE;
  const files = buildFiles(sources, options);
  if (options.package && options.endpoint && !options.check) {
    const repository = repositoryAround(outDir);
    if (repository) {
      throw new Error(`${outDir} is inside the repository at ${repository}. The skill package holds your bridge's address, so write it elsewhere: add --out and a folder outside the repository.`);
    }
  }
  if (options.check) {
    const stale = files.filter(([path, contents]) => {
      const full = join(outDir, path);
      return !existsSync(full) || readFileSync(full, 'utf8') !== contents;
    });
    if (stale.length) {
      console.error(`Out of date: ${stale.map(([path]) => path).join(', ')}. Run "npm run alexa:model".`);
      process.exit(1);
    }
    console.log('The Alexa model follows the rules and the generated files are up to date.');
    return;
  }
  for (const [path, contents] of files) {
    const full = join(outDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }
  const { intents } = model.interactionModel.languageModel;
  const samples = intents.reduce((n, intent) => n + intent.samples.length, 0);
  console.log(`Wrote ${files.length} files to ${outDir}`);
  console.log(`  invocation name: "${model.interactionModel.languageModel.invocationName}"`);
  console.log(`  ${intents.length} intents, ${samples} sample phrases, locales: ${sources.source.locales.join(', ')}`);
  if (options.package && !options.endpoint) console.log(`  The skill package still has the placeholder address ${PLACEHOLDER_ENDPOINT}; pass --endpoint, and --out with a folder outside any repository.`);
  if (options.package && options.endpoint) console.log(`  To create the skill from it: cd "${outDir}" && ask deploy`);
  if (!options.package) console.log('  Paste models/<your Echo language>.json into the JSON Editor of the Alexa developer console.');
}

if (startedAs(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
