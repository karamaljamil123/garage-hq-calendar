/**
 * Turns a transcribed utterance into a bridge command. Anything that is not clearly a command is
 * chat for Claude. Patterns are anchored to the whole utterance so ordinary questions that merely
 * contain a command word ("how do I stop a nosebleed") are never hijacked.
 */

export type Command =
  | { type: 'stop'; thanks?: boolean }
  | { type: 'read'; again: boolean }
  | { type: 'note'; text: string }
  | { type: 'new' }
  | { type: 'model'; choice: string }
  | { type: 'continue'; text: string }
  | { type: 'repeat' }
  | { type: 'status' }
  | { type: 'help' }
  | { type: 'skip' }
  | { type: 'chat'; text: string };

/** Speech recognition rarely spells the name right. */
const CLAUDE = '(?:claude|claud|clawed|clawd|clod|cloud|claude\'s|claudes|clouds)';
const ADDRESSEE = `(?:(?:my |the |all my |all the )?${CLAUDE}(?: code| coat| cowork| co work| desktop| chat)?|cowork|co work|my assistants?|my agents?|the agents?)`;

/** Every whole-utterance pattern, so they can all be compiled when the Worker starts. */
const PATTERNS: RegExp[] = [];

/** A pattern for the whole utterance. It is only ever run on text from `normalize`, which is lower case. */
function re(source: string): RegExp {
  const pattern = new RegExp(`^(?:${source})$`);
  PATTERNS.push(pattern);
  return pattern;
}

const STOP = re(
  "(?:ok |okay |alexa |please )?(?:stop|cancel|exit|quit|end|close|goodbye|good bye|bye|bye bye|i'm done|im done|i am done|we're done|that's all|thats all|that is all|that's it|thats it|that'll be all|never ?mind|nothing|nothing else|no|nope|no thanks|no thank you|shut up|be quiet|go away|done)(?: now| please| claude| thanks| thank you| for now)?",
);
const THANKS = re("(?:ok |okay |great |perfect |cool )?(?:thanks|thank you|thanks a lot|thank you very much|cheers|that's all thanks|thats all thanks|thanks that's all|thank you that's all|thanks bye|thank you bye)(?: claude| so much)?");
const READ = [
  re('(?:please )?(?:read|check|play|get|hear|show|give)(?: me)?(?: out)?(?: for)?(?: my| the| any| all my)?(?: new| unread| latest)? messages?(?<again> again)?'),
  re('(?:do i have |have i got |are there |is there )?(?:any |some |a )?(?:new |unread )?messages?(?: for me| waiting)?'),
  re(`what(?:'s| is| are)? (?:my (?:new )?messages|new|the latest|waiting(?: for me)?)`),
  re(`what (?:messages do i have|did (?:${CLAUDE}|${CLAUDE} code|cowork|they|it|he|she) (?:say|want|send)|did i miss|have i missed)`),
  re("anything new|any news|what's new|whats new"),
  re('(?:read|play|say) (?:them|those|it|that message|the messages?)(?<again> again)?'),
];
/** Sessions the user can only mean as "one of my other Claudes", never the voice they are talking to. */
const OTHER_CLAUDES = `(?:(?:my |the |all my |all the )?${CLAUDE} (?:code|coat|cowork|co work|desktop|chat)|(?:my|the|all my|all the) ${CLAUDE}|cowork|co work|my assistants?|my agents?|the agents?)`;

const NOTE_NOUN = '(?:a |an |another )?(?:quick |voice |new )?(?:note|message|memo|reminder)';
const SAYING = '(?: that| saying| to say| which says)';
/** Verbs that also start a request to draft something ("write a message to my boss saying ..."). */
const DRAFTING = '(?:send|save|add|write|record)';
const NOTE = [
  // Dictation: "take a note ...", "leave a message for Claude Code saying ...".
  re(`(?:please )?(?:take|make|leave|jot)(?: me| down)? ${NOTE_NOUN}(?: (?:for|to) (?<who>${ADDRESSEE}))?${SAYING}?[\\s:,]+(?<text>.+)`),
  // "write/send/save a message ..." is a note only when it is addressed to a Claude or is plainly
  // dictation. "Write a message to my boss" is a job for the voice itself, so it stays chat.
  re(`(?:please )?${DRAFTING}(?: me| down)? ${NOTE_NOUN} (?:for|to) (?<who>${ADDRESSEE})${SAYING}?[\\s:,]+(?<text>.+)`),
  re(`(?:please )?${DRAFTING}(?: me| down)? ${NOTE_NOUN}${SAYING}[\\s:,]+(?<text>.+)`),
  re(`(?:please )?${DRAFTING}(?: me| down)? ${NOTE_NOUN}(?![\\s:,]+(?:to|for|about|of|on|from|in|with|regarding|concerning)\\b)[\\s:,]+(?<text>.+)`),
  re('note to self(?: that)?[\\s:,]+(?<text>.+)'),
  re('note that[\\s:,]+(?<text>.+)'),
  // "note buy milk" is a note; "note taking apps" is a question.
  re('note (?!(?:to self|that|taking|takers?|books?|pads?|paper|apps?|worthy|cards?|values?|names?|durations?|frequenc(?:y|ies))\\b)(?<text>.+)'),
  re(`(?:please )?(?:tell|remind|let|message|ping) (?<who>${ADDRESSEE})(?: know)?(?: that| to)? (?<text>.+)`),
  // "ask claude ..." is a question for the voice itself; "ask claude code to ..." is a note.
  re(`(?:please )?ask (?<who>${OTHER_CLAUDES})(?: that| to| if| whether)? (?<text>.+)`),
  // "remember that the gate code changed", but not "remember the alamo" or "remember that time we ...".
  re('remember (?:that|this|to)[\\s:,]+(?!time\\b)(?<text>.+)'),
];
/** A note command with nothing after it. A bare "write a message" is left for the voice to ask about. */
const NOTE_EMPTY = [
  re(`(?:please )?(?:take|make|leave|jot)(?: me| down)? ${NOTE_NOUN}(?: (?:for|to) ${ADDRESSEE})?`),
  re(`(?:please )?${DRAFTING}(?: me| down)? ${NOTE_NOUN} (?:for|to) ${ADDRESSEE}`),
  re(`(?:please )?${DRAFTING}(?: me| down)? (?:a |an |another )?(?:quick |voice |new )?(?:note|memo|reminder)`),
];
/** A note with nothing in it yet: "take a note please", "make a note of that". */
const NO_NOTE_BODY = re('(?:please|thanks|thank you|now|for me|of (?:that|this|it))(?: please)?');

/** Leading "hey claude", "ask claude" and the like are just ways of addressing the voice. */
const ADDRESS_PREFIX = new RegExp(`^(?:(?:hey|hi|ok|okay|ask|yo) ${CLAUDE}|claude)[,:]? (?=\\S)`, 'i');
/** The same, as the recogniser may spell it; used only to look for a command behind the name. */
const SPOKEN_ADDRESS = new RegExp(`^(?:(?:hey|hi|ok|okay|yo) )?${CLAUDE} (?=\\S)`);
const POLITE_LEAD = /^(?:please |(?:can|could|will|would) you (?:please )?)(?=\S)/;
const POLITE_TAIL = /(?<=\S)(?: please| thanks| thank you)+$/;
/** "My answer is stop": the words after it are an answer to pass on exactly, never a command. */
const ANSWER_LEAD = /^(?:(?:my|the) (?:answer|reply) is|answer with|reply with)[,:]? +(?=\S)/i;

const HARD_STOP = re("(?:ok |okay |alexa |please )?(?:stop|cancel|exit|quit|goodbye|good bye|bye|bye bye|never ?mind|shut up|be quiet|go away)(?: now| please| claude| thanks| thank you| for now)?");
const NEW = [
  re('(?:start |begin |open )?(?:a |an |another )?(?:new|fresh|different) (?:conversation|chat|topic|start|session|subject)'),
  re('(?:start over|start again|start from scratch|fresh start|reset|clean slate)'),
  re('(?:forget|clear|reset|wipe|erase)(?: all| about)?(?: that| this| it| everything| the conversation| this conversation| our conversation| the chat| the history| your memory)'),
];
const CONTINUE = re('(?:please |ok |okay |yes )?(?:continue|go on|keep going|carry on|go ahead|the rest|read the rest|say the rest|finish|finish that|finish it|more|tell me more|and then|then what|what else|is it ready|is that ready|are you done|are you done yet|are you ready|ready)(?: please)?');
const REPEAT = re('(?:please |can you |could you )?(?:repeat|repeat that|repeat it|say that again|say it again|again|what did you say|what was that|pardon|come again|one more time|sorry what)(?: please)?');
const STATUS = [
  re('(?:bridge |connection )?status'),
  re("(?:what|which) model (?:are you|is this|is that|are you using|am i talking to|are you running)(?: on| using)?"),
  re('are you (?:connected|working|online|there|still there)'),
  re("what(?:'s| is) your status"),
];
const HELP = re("help|help me|what can (?:you|i) (?:do|say|ask)|how does this work|how do i use (?:this|you)|what are my options|options");
const SKIP = re("skip|skip it|skip that|skip this|skip the question|skip that question|ask me later|ask again later|not now|not right now|later|maybe later|pass|i'll answer later|no answer");

/** Model names as people say them and as the recogniser spells them. */
const MODEL_NAMES: Record<string, string> = {
  opus: 'opus',
  'opus five': 'opus',
  sonnet: 'sonnet',
  sonet: 'sonnet',
  sonic: 'sonnet',
  haiku: 'haiku',
  'hi coo': 'haiku',
  'high coo': 'haiku',
  haikou: 'haiku',
  fable: 'fable',
};
/** Descriptions that mean a model only when they are followed by "one" or "model". */
const MODEL_TRAITS: Record<string, string> = {
  smart: 'opus',
  smartest: 'opus',
  best: 'opus',
  balanced: 'sonnet',
  middle: 'sonnet',
  fast: 'haiku',
  faster: 'haiku',
  fastest: 'haiku',
  quick: 'haiku',
  quicker: 'haiku',
  cheap: 'haiku',
  'most capable': 'fable',
  strongest: 'fable',
};
const MODEL_DEFAULTS: Record<string, string> = { default: 'default', normal: 'default', usual: 'default' };
const MODEL_WORDS: Record<string, string> = { ...MODEL_NAMES, ...MODEL_TRAITS, ...MODEL_DEFAULTS };

const oneOf = (words: Record<string, string>) => `(?:${Object.keys(words).join('|')})`;
const MODEL_VERB = '(?:use|switch to|switch|change to|talk to|let me talk to|(?:set|change|switch)(?: the)? model to)';
const MODEL = [
  // By name: "use haiku", "switch to the sonnet model".
  re(`(?:please )?${MODEL_VERB}(?: the| a| claude)? (?<choice>${oneOf(MODEL_NAMES)})(?: model| one| version)?(?: please)?`),
  // By description, only when it plainly means a model: "use the fast one", not "use the quick version".
  re(`(?:please )?${MODEL_VERB}(?: the| a)? (?<choice>${oneOf(MODEL_TRAITS)}) (?:model|one)(?: please)?`),
  re(`(?:please )?${MODEL_VERB}(?: the| your)? (?<choice>${oneOf(MODEL_DEFAULTS)})(?: model| one)?(?: please)?`),
];

/** Maps a spoken model word ("the fast one", "sonnet") to opus | sonnet | haiku | fable | default. */
export function modelChoice(spoken: string): string | null {
  const key = normalize(spoken)
    .replace(/^(?:the|a|claude) /, '')
    .replace(/ (?:model|one|version)$/, '');
  return MODEL_WORDS[key] ?? null;
}

export function normalize(raw: string): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tidyNote(text: string, who?: string): string {
  const body = text.trim().replace(/^(?:that|to|saying)\s+/i, '');
  const sentence = body.charAt(0).toUpperCase() + body.slice(1);
  const target = who ? normalize(who) : '';
  if (/code|coat/.test(target)) return `For Claude Code: ${sentence}`;
  if (/co ?work/.test(target)) return `For Cowork: ${sentence}`;
  return sentence;
}

/** True when the words after "take a note" are not a note at all ("please", "of that"). */
export function isEmptyNote(raw: string): boolean {
  const text = normalize(raw);
  return !text || NO_NOTE_BODY.test(text);
}

/**
 * The utterance as heard, then without a leading "claude," and without "can you ... please" around
 * it, so "Claude, read my messages" and "could you read my messages please" are still commands.
 */
function readings(text: string): string[] {
  const out = [text];
  const add = (candidate: string) => {
    if (candidate && !out.includes(candidate)) out.push(candidate);
  };
  const unaddressed = (t: string) => t.replace(SPOKEN_ADDRESS, '');
  const plainer = (t: string) => t.replace(POLITE_LEAD, '').replace(POLITE_TAIL, '');
  add(unaddressed(text));
  add(plainer(text));
  add(plainer(unaddressed(text)));
  add(unaddressed(plainer(text)));
  return out;
}

/** The command in one reading of the utterance, or null when that reading is not a command. */
function commandIn(text: string, original: string): Command | null {
  if (THANKS.test(text)) return { type: 'stop', thanks: true };
  if (STOP.test(text)) return { type: 'stop' };
  if (SKIP.test(text)) return { type: 'skip' };
  if (REPEAT.test(text)) return { type: 'repeat' };
  if (HELP.test(text)) return { type: 'help' };
  if (CONTINUE.test(text)) return { type: 'continue', text: original };

  for (const pattern of READ) {
    const m = pattern.exec(text);
    if (m) return { type: 'read', again: Boolean(m.groups?.again) || /again$/.test(text) };
  }
  for (const pattern of NEW) if (pattern.test(text)) return { type: 'new' };
  for (const pattern of STATUS) if (pattern.test(text)) return { type: 'status' };

  for (const pattern of MODEL) {
    const choice = pattern.exec(text)?.groups?.choice;
    if (choice) return { type: 'model', choice: MODEL_WORDS[choice]! };
  }

  for (const pattern of NOTE_EMPTY) if (pattern.test(text)) return { type: 'note', text: '' };
  for (const pattern of NOTE) {
    const m = pattern.exec(text);
    const body = m?.groups?.text?.trim();
    if (m && body) return { type: 'note', text: NO_NOTE_BODY.test(body) ? '' : tidyNote(body, m.groups?.who) };
  }
  return null;
}

export function parseCommand(raw: string): Command {
  const original = String(raw ?? '').trim();
  const text = normalize(original);
  if (!text) return { type: 'chat', text: '' };
  for (const reading of readings(text)) {
    const command = commandIn(reading, original);
    if (command) return command;
  }
  return { type: 'chat', text: original.replace(ADDRESS_PREFIX, '') };
}

/** True for words that should end the session even while a question is waiting for an answer. */
export function isHardStop(raw: string): boolean {
  return readings(normalize(raw)).some((reading) => HARD_STOP.test(reading));
}

/** True when the user declines to answer a waiting question for now. */
export function isSkip(raw: string): boolean {
  return readings(normalize(raw)).some((reading) => SKIP.test(reading));
}

/** The words after "my answer is", or null when the utterance does not start that way. */
export function explicitAnswer(raw: string): string | null {
  const text = String(raw ?? '').trim();
  const lead = ANSWER_LEAD.exec(text);
  return lead ? text.slice(lead[0].length).trim() || null : null;
}

/**
 * Compiles the patterns above. The JavaScript engine compiles a pattern the first two times it is
 * used, and for this many patterns that costs more processor time than Cloudflare's free plan gives
 * one request (10 ms). Called while the Worker starts, which has its own, far larger allowance.
 */
export function warmCommands(): void {
  const sample = 'hey claude could you tell me what the weather is like please';
  for (let run = 0; run < 2; run++) {
    for (const pattern of PATTERNS) pattern.test(sample);
    parseCommand(sample);
    isHardStop(sample);
    isSkip(sample);
    isEmptyNote(sample);
    explicitAnswer(sample);
    modelChoice(sample);
  }
}
