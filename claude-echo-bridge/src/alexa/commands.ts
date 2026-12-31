/**
 * Turns a transcribed utterance into a bridge command. Anything that is not clearly a command is
 * chat for Claude. Patterns are anchored to the whole utterance so ordinary questions that merely
 * contain a command word ("how do I stop a nosebleed") are never hijacked.
 *
 * When in doubt an utterance is chat: the voice is told how notes and messages work, so it can say
 * what to say instead, whereas a question swallowed as a command just looks broken.
 */

export type Command =
  | { type: 'stop'; thanks?: boolean }
  | { type: 'read'; again: boolean }
  /** `label` is set when the note names a Claude, also while `text` is still empty. */
  | { type: 'note'; text: string; label?: string }
  | { type: 'new' }
  | { type: 'model'; choice: string }
  | { type: 'continue'; text: string }
  | { type: 'repeat' }
  | { type: 'status' }
  | { type: 'help' }
  /** `text` is what was said, for when there is nothing to skip and it was meant for Claude. */
  | { type: 'skip'; text?: string }
  | { type: 'chat'; text: string };

/** What goes in front of a note that names the Claude it is for. The connector reads these too. */
export const NOTE_LABELS = { code: 'For Claude Code: ', cowork: 'For Cowork: ' } as const;

/** "Cloud" is how the recogniser often hears the name, but "the cloud provider" is not a Claude. */
const CLOUD = '(?:cloud|clouds)(?! (?:provider|providers|team|services?|storage|computing|platforms?|console|company|bill|account|servers?|backups?|drive|architect|engineer|engineering|migration|costs?)\\b)';
/** Speech recognition rarely spells the name right. */
const CLAUDE = `(?:claude|claud|clawed|clawd|clod|claude's|claudes|${CLOUD})`;
/** The spellings that are not also everyday words ("the cloud"). */
const CLAUDE_NAME = "(?:claude|claud|clawed|clawd|claude's|claudes)";
const SURFACE = '(?:code|coat|cowork|co work|desktop|chat)';
/** Cowork by itself, but not "cowork spaces near me". */
const COWORK = '(?:cowork|co work)(?! (?:spaces?|places?|offices?|desks?|memberships?|cafes?)\\b)';
const ADDRESSEE = `(?:(?:my |the |all my |all the )?${CLAUDE}(?: ${SURFACE})?|${COWORK}|my assistants|my agents|the agents)`;
/** A Claude named plainly enough that "write a message to ..." can only mean one of the user's sessions. */
const A_CLAUDE = `(?:(?:my |the |all my |all the )?(?:${CLAUDE_NAME}(?: ${SURFACE})?|${CLAUDE} ${SURFACE})|(?:my|all my|all the) clouds|${COWORK})`;
/** The same, but never the voice itself: "a message for Claude" may be meant for the Claude being spoken to. */
const A_SESSION = `(?:(?:my |the |all my |all the )?${CLAUDE} ${SURFACE}|(?:my|the|all my|all the) ${CLAUDE_NAME}|(?:my|all my|all the) clouds|${COWORK})`;
/** Sessions the user can only mean as "one of my other Claudes", never the voice they are talking to. */
const OTHER_CLAUDES = `(?:(?:my |the |all my |all the )?${CLAUDE} ${SURFACE}|(?:my|the|all my|all the) ${CLAUDE}|${COWORK}|my assistants|my agents|the agents)`;

/** Every pattern, so they can all be compiled when the Worker starts. */
const PATTERNS: RegExp[] = [];

function keep(pattern: RegExp): RegExp {
  PATTERNS.push(pattern);
  return pattern;
}

/** A pattern for the whole utterance. It is only ever run on text from `normalize`, which is lower case. */
function re(source: string): RegExp {
  return keep(new RegExp(`^(?:${source})$`));
}

const STOP_WORDS =
  "stop|stop it|stop that|stop talking|cancel|exit|quit|end|close|goodbye|good bye|bye|bye bye|good night|goodnight|see you|see you later|talk to you later|i'm done|im done|i am done|i'm finished|i am finished|we're done|we are done|all done|finished|that's all|thats all|that is all|that's it|thats it|that'll be all|that will be all|that'll do|that's everything|that is everything|that's enough|that is enough|enough|no more|never ?mind|nothing|nothing else|no|nope|no (?:thanks|thank you)(?: that's all| that is all| that will be all)?|no nothing|no that's all|no that's it|i'm good|i am good|no i'm good|no i am good|we're finished|we are finished|shut up|be quiet|quiet|go away|done|end (?:the |this )?(?:conversation|session)|(?:exit|close|quit|leave) (?:the )?(?:bridge|claude bridge|skill)";
const STOP = re(`(?:ok |okay |alexa |please |just )?(?:${STOP_WORDS})(?: now| please| claude| thanks| thank you| for now)?`);
const THANKS = re(
  "(?:ok |okay |great |perfect |cool )?(?:(?:thanks|thank you|thanks a lot|thank you very much|cheers)(?: claude| so much)?(?: that's all| thats all| that is all| that's it| that will be all| bye| goodbye| good night)?|that's all thanks|thats all thanks|that's all thank you)",
);
/** Words that end the session even while a question is waiting for an answer. */
const HARD_STOP = re(
  '(?:ok |okay |alexa |please |just )?(?:stop|stop it|stop that|stop talking|cancel|exit|quit|goodbye|good bye|bye|bye bye|never ?mind|shut up|be quiet|go away)(?: now| please| claude| thanks| thank you| for now)?',
);

const MSG = '(?:messages?|notifications?)';
const READ = [
  re(`(?:let me )?(?:read|check|play|get|hear|show|give|tell)(?: me)?(?: out)?(?: for)?(?: the rest of)?(?: my| the| any| all| all my| all the)?(?: new| unread| latest| last| next)? ${MSG}(?<again> again| one more time| once more)?`),
  re(`(?:do i have |have i got |are there |is there |do you have |have you got |got )?(?:any |some |a )?(?:new |unread |more |next )?${MSG}(?: for me| waiting| waiting for me)?`),
  re(`what(?:'s| is| are)? (?:my (?:new )?${MSG}|the ${MSG}|new|the latest|waiting(?: for me)?)`),
  re(`what ${MSG} (?:do i have|are there|have i got|are waiting)`),
  // "What did Claude Code say" is about a message. "What did he say" is a follow-up for Claude.
  re(`what did (?:${OTHER_CLAUDES}|${CLAUDE}) (?:say|want|send)|what did i miss|what have i missed`),
  re(`did (?:${OTHER_CLAUDES}|${CLAUDE}) (?:say (?:anything|something)|leave (?:me )?(?:a message|any messages|a note|anything)|send (?:me )?(?:a message|any messages|anything)|message me)`),
  re('did (?:anyone|anybody|someone) (?:leave (?:me )?(?:a message|any messages|a note|anything)|send (?:me )?(?:a message|any messages|anything)|message me)'),
  re(`has (?:${OTHER_CLAUDES}) (?:finished|replied|answered|said anything)`),
  re(`(?:is there |do you have |have you got |do i have |got )?anything (?:new|waiting|for me|waiting for me)(?: for me)?|what do you have for me|any updates(?: from (?:${OTHER_CLAUDES}|${CLAUDE}))?|what's new|whats new|what is new`),
  // "Read it" answers an offer from Claude ("want me to read it?"), so it is not here.
  re('(?:read|play) (?:them|those|that message|the messages?|the next ones?)(?<again> again)?'),
];
const READ_AGAIN = re(`(?:repeat|replay) (?:my |the )?(?:last |latest )?${MSG}`);

const NOTE_NOUN = '(?:a |an |another )?(?:quick |voice |new )?(?:note|message|memo|reminder)';
const SAYING = '(?: that says| that| saying| to say| which says)';
/** Verbs that dictate: the words after "take a note" are the note. */
const DICTATE = '(?:take|make|leave|jot)';
/** Verbs that file something, unless what follows says who or what it is about ("add a reminder to call mum"). */
const FILE = '(?:save|add|record)';
/** Verbs that ask the voice to write something itself ("write a note thanking the team"), unless a Claude is named. */
const DRAFT = '(?:write|send|compose|draft|pass|pass on|forward)';
/** After "remember that", these make it a question about something half-remembered, not a fact to keep. */
const RECALLED = '(?:time|one|song|movie|film|show|episode|video|restaurant|joke|guy|girl|place|thing|story|scene|quote)';
const NOT_ABOUT = '(?!(?:to|for|about|of|on|from|in|with|regarding|concerning)\\b)';
/** "Leave a note for my neighbour" is about a person the bridge cannot reach, so the voice should hear it. */
const NOT_FOR_SOMEONE = '(?! (?:for|to) (?:my|our|his|her|their|your) )';
const NOT_A_KIND_OF_NOTE = '(?!(?:taking|takers?|books?|pads?|paper|apps?|worthy|cards?|values?|names?|durations?|frequenc(?:y|ies))\\b)';
const NOTE = [
  // "take a note ...", "leave a message for Claude Code saying ...".
  re(`${DICTATE}(?: me| down)? ${NOTE_NOUN}(?: (?:for|to) (?<who>${ADDRESSEE}))?${NOT_FOR_SOMEONE}${SAYING}? (?<text>.+)`),
  // "save a note for Cowork ...", "add a note that ...", "add a note buy stamps".
  re(`${FILE}(?: me| down)? ${NOTE_NOUN} (?:for|to) (?<who>${A_CLAUDE})${SAYING}? (?<text>.+)`),
  re(`${FILE}(?: me| down)? ${NOTE_NOUN}${SAYING} (?<text>.+)`),
  re(`${FILE}(?: me| down)? ${NOTE_NOUN} ${NOT_ABOUT}(?<text>.+)`),
  // "write a message to Claude Code ..." names one of the user's sessions; "write a message to my boss" does not.
  re(`${DRAFT}(?: me| down)? ${NOTE_NOUN} (?:for|to) (?<who>${A_CLAUDE})${SAYING}? (?<text>.+)`),
  // "send Claude Code a note ...", "leave Cowork a message ...".
  re(`(?:${DICTATE}|${DRAFT}|give) (?<who>${A_CLAUDE}) ${NOTE_NOUN}${SAYING}? (?<text>.+)`),
  // "note for Claude Code ...", "message for Cowork ...".
  re(`${NOTE_NOUN} (?:for|to) (?<who>${A_SESSION})${SAYING}? (?<text>.+)`),
  // "write down ...", "note down ...", "take this down ...".
  re(`(?:write|jot|note)(?: this| that| it)? down(?: for me)? (?:${NOTE_NOUN} )?(?:that )?(?<text>.+)`),
  re('take this down(?: for me)? (?!a notch\\b)(?:that )?(?<text>.+)'),
  re(`(?:new|another) (?:voice )?(?:note|memo) ${NOT_A_KIND_OF_NOTE}(?<text>.+)`),
  re('note to self(?: that)? (?<text>.+)'),
  re('note that (?<text>.+)'),
  // "note buy milk" is a note; "note taking apps" and "note the difference between ..." are questions.
  re(`note (?!(?:to self|that|down|this down|it down|the differences?)\\b)${NOT_A_KIND_OF_NOTE}(?<text>.+)`),
  re(`(?:tell|remind|let|message|ping) (?<who>${ADDRESSEE})(?: know)?(?: that| to)? (?<text>.+)`),
  // "ask claude ..." is a question for the voice itself; "ask claude code to ..." is a note.
  re(`ask (?<who>${OTHER_CLAUDES})(?: that| to| if| whether)? (?<text>.+)`),
  // "remember that the gate code changed", but not "remember that song by ..." or "remember that time we ...".
  re(`remember (?:that|to) (?!${RECALLED}\\b)(?<text>.+)`),
  re(`remember this (?!(?:conversation|chat|discussion|${RECALLED})\\b)(?<text>.+)`),
];
/** A note command with nothing after it. A bare "write a note" is left for the voice to ask about. */
const NOTE_EMPTY = [
  re(`${DICTATE}(?: me| down)? ${NOTE_NOUN}(?: (?:for|to) (?<who>${ADDRESSEE}))?`),
  re(`${FILE}(?: me| down)? ${NOTE_NOUN}(?: (?:for|to) (?<who>${A_CLAUDE}))?`),
  re(`${DRAFT}(?: me| down)? ${NOTE_NOUN} (?:for|to) (?<who>${A_CLAUDE})`),
  re(`(?:${DICTATE}|${DRAFT}|give) (?<who>${A_CLAUDE}) ${NOTE_NOUN}`),
  re(`(?:i have |i've got |here's |here is )?${NOTE_NOUN} (?:for|to) (?<who>${A_SESSION})`),
  re('(?:a |another |new )?(?:quick |voice )?(?:note|memo)'),
  re('(?:write|jot|note)(?: this| that| it)? down(?: for me)?|take this down(?: for me)?'),
];
/** A note with nothing in it yet: "take a note please", "make a note of that", "take a note Claude". */
const NO_NOTE_BODY = re(`(?:please|thanks|thank you|now|for me|of (?:that|this|it)|${CLAUDE})(?: please)?`);

const NEW = [
  re('(?:start |begin |open )?(?:a |an |another )?(?:new|fresh|different) (?:conversation|chat|topic|start|session|subject)|another (?:conversation|chat|topic|session|subject)'),
  re('start over|start again|start from scratch|begin again|restart|fresh start|reset|clean slate'),
  // "Forget it" and "forget that" are ways of saying never mind, so only the conversation itself counts.
  re('(?:forget|clear|reset|wipe|erase|delete)(?: all| about)? (?:everything|(?:the |this |our |my )?(?:conversation|chat|history|chat history|conversation history)|your memory)'),
];
const CONTINUE = re(
  "(?:please |ok |okay |yes |yeah |yep |sure )?(?:continue|continue reading|go on|keep going|keep reading|keep talking|carry on|go ahead|the rest|and the rest|read the rest|hear the rest|give me the rest|read on|read more|say more|say the rest|tell me the rest|what's the rest|what is the rest|finish|finish that|finish it|more|tell me more|next|and then|then what|what else|is it ready|is that ready|is the answer ready|is it done|is it done yet|are you done|are you done yet|are you finished|have you finished|are you ready|ready|i'm ready|i am ready)(?: please)?",
);
const REPEAT = re(
  "(?:please |can you |could you |sorry )?(?:repeat|repeat that|repeat it|repeat the last thing|repeat the question|repeat the answer|say that again|say it again|say again|say that one more time|say it one more time|say the question again|read it again|read that again|play it again|play that again|tell me again|ask me again|ask again|again|once more|one more time|what did you say|what did you just say|what was that|what was the question|what's the question|what is the question|what|sorry|sorry what|pardon|pardon me|excuse me|huh|come again|i didn't catch that|i did not catch that|i didn't hear that|i did not hear that|i didn't hear you|i did not hear you|i didn't get that|i missed that)(?: please)?",
);
const STATUS = [
  re('(?:bridge |connection )?status'),
  re('(?:what|which) model (?:are you|is this|are you using|am i talking to|are you running|do you use|am i using)(?: on| using)?|who am i talking to'),
  re('are you (?:connected|working|online|there|still there)'),
  re("what(?:'s| is) (?:your|the)(?: bridge)? status"),
  re('is the bridge (?:working|connected|online|up|on)'),
  re('(?:which|what) (?:claude|version) (?:is this|are you|am i talking to)'),
];
const HELP = re(
  'help|help me|i need help|what can (?:you|i) (?:do|say|ask)(?: for me| to you)?|what do i say|what should i say|how does this work|how do i (?:use (?:this|you)|leave a (?:note|message)|read my messages|answer|answer a question|change (?:the )?model)|what are the commands|what commands are there|commands|instructions',
);
const SKIP = re(
  "skip|skip it|skip that|skip this|skip one|skip that one|skip this one|skip for now|skip that for now|skip the question|skip that question|skip this question|next question|ask me later|ask again later|ask me again later|not now|not right now|later|maybe later|pass|i'll answer later|i will answer later|answer later|i'll tell you later|i'll get back to you|come back to that|let me think about it|i don't want to answer|i would rather not say|i'd rather not say|no answer",
);

/** Model names as people say them and as the recogniser spells them. */
const MODEL_NAMES: Record<string, string> = {
  opus: 'opus',
  'opus five': 'opus',
  'opus 5': 'opus',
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
  smarter: 'opus',
  smartest: 'opus',
  best: 'opus',
  balanced: 'sonnet',
  middle: 'sonnet',
  fast: 'haiku',
  faster: 'haiku',
  fastest: 'haiku',
  quick: 'haiku',
  quicker: 'haiku',
  quickest: 'haiku',
  cheap: 'haiku',
  cheaper: 'haiku',
  cheapest: 'haiku',
  'most capable': 'fable',
  strongest: 'fable',
};
const MODEL_DEFAULTS: Record<string, string> = { default: 'default', normal: 'default', usual: 'default' };
const MODEL_WORDS: Record<string, string> = { ...MODEL_NAMES, ...MODEL_TRAITS, ...MODEL_DEFAULTS };

const oneOf = (words: Record<string, string>) => `(?:${Object.keys(words).join('|')})`;
const MODEL_VERB = '(?:use|switch to|switch back to|go back to|back to|change back to|switch|change to|talk to|let me talk to|(?:set|change|switch)(?: the)? models? to)';
const MODEL_TAIL = '(?: instead| again)?(?: please)?';
const MODEL = [
  // By name: "use haiku", "switch to the sonnet model".
  re(`${MODEL_VERB}(?: the| a| claude)? (?<choice>${oneOf(MODEL_NAMES)})(?: model| one| version)?${MODEL_TAIL}`),
  // By description, only when it plainly means a model: "use the fast one", not "use the quick version".
  re(`${MODEL_VERB}(?: the| a)? (?<choice>${oneOf(MODEL_TRAITS)}) (?:model|one)${MODEL_TAIL}`),
  // A superlative needs no noun: "use the fastest".
  re(`${MODEL_VERB} the (?<choice>smartest|fastest|quickest|cheapest|strongest|most capable)${MODEL_TAIL}`),
  re(`${MODEL_VERB}(?: the| your)? (?<choice>${oneOf(MODEL_DEFAULTS)})(?: model| one)?${MODEL_TAIL}`),
];
const MODEL_RESET = re('reset (?:the |your )?model');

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

/** `normalize`, plus where in the original each character of the result came from. */
function normalizeWithMap(raw: string): { text: string; at: number[] } {
  let text = '';
  const at: number[] = [];
  let gap = false;
  for (let i = 0; i < raw.length; i += 1) {
    for (const lowered of raw[i]!.toLowerCase()) {
      const ch = lowered === '’' || lowered === '‘' ? "'" : lowered;
      if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === "'") {
        if (gap && text) {
          text += ' ';
          at.push(i);
        }
        gap = false;
        text += ch;
        at.push(i);
      } else gap = true;
    }
  }
  return { text, at };
}

/** Characters that belong to the word they stand in front of: "$5", "#12", "(maybe)". */
const OPENERS = '$£€¥#@+(["“‘';

/**
 * The words between two positions of the normalized text, as they were said: with their capitals,
 * decimal points and symbols ("3.5 million", "v2.0.1", "5:30 p.m."). Null when the positions
 * cannot be traced back.
 */
function asSaid(raw: string, normalized: string, start: number, end: number): string | null {
  const map = normalizeWithMap(raw);
  if (map.text !== normalized || start < 0 || start >= end || end > map.at.length) return null;
  let from = map.at[start]!;
  let to = map.at[end - 1]! + 1;
  while (from > 0 && OPENERS.includes(raw[from - 1]!)) from -= 1;
  while (to < raw.length && !/\s/.test(raw[to]!)) to += 1;
  return (
    raw
      .slice(from, to)
      .replace(/[\s,;:–—-]+$/, '')
      .trim() || null
  );
}

function labelFor(who: string | undefined): string {
  const target = who ? normalize(who) : '';
  if (/code|coat/.test(target)) return NOTE_LABELS.code;
  if (/co ?work/.test(target)) return NOTE_LABELS.cowork;
  return '';
}

function tidyNote(text: string, label: string): string {
  const body = text.trim().replace(/^(?:that|to|saying|of)\s+/i, '');
  return label + body.charAt(0).toUpperCase() + body.slice(1);
}

/** True when the words after "take a note" are not a note at all ("please", "of that"). */
export function isEmptyNote(raw: string): boolean {
  const text = normalize(raw);
  return !text || NO_NOTE_BODY.test(text);
}

/** One way of reading the utterance: a stretch of the normalized text with the wrapping words left off. */
interface Reading {
  text: string;
  start: number;
  end: number;
  /** Read without a leading "can you", so it was put as a question. */
  asked: boolean;
  /** Read without a leading "can I": "can I leave a note for the mailman" is not dictation. */
  own?: boolean;
}

/**
 * Taken off what is sent to Claude: "hey claude, ..." and "ask claude (to) ...". A name that the
 * sentence is about stays: "Claude Code is slow today", "Claude Monet, who was he", "okay cloud storage".
 */
const NOT_A_SUBJECT = '(?!(?:code|coat|cowork|co work|desktop|chat|opus|sonnet|haiku|fable|\\d)\\b)';
const ADDRESS_PREFIX = new RegExp(
  `^(?:(?:hey|hi|hello|yo) ${CLAUDE}[,:]? +${NOT_A_SUBJECT}|(?:ok|okay) ${CLAUDE_NAME}[,:]? +${NOT_A_SUBJECT}|ask ${CLAUDE_NAME}[,:]? +${NOT_A_SUBJECT}(?:to +(?!(?:what|which|whom|who|whose|where|when|how)\\b))?|claude[,:] +)(?=\\S)`,
  'i',
);
/** The same, as the recogniser may spell it; used only to look for a command behind the name. */
const SPOKEN_ADDRESS = keep(new RegExp(`^(?:(?:hey|hi|hello|ok|okay|yo) )?${CLAUDE} (?=\\S)`));
/** "Ask Claude to read my messages": the same as saying it to the voice. */
const ASK_LEAD = keep(new RegExp(`^ask ${CLAUDE} (?:to )?(?=\\S)`));
const FILLER_LEAD = keep(/^(?:ok|okay|um|uh|er|erm|alexa|just|i said) (?=\S)/);
const PLEASE_LEAD = keep(/^please (?=\S)/);
const CAN_YOU_LEAD = keep(/^(?:can|could|will|would) you (?:please )?(?=\S)/);
const WISH_LEAD = keep(/^(?:(?:can|could) we (?:please )?|let's |lets |let us |you can |i(?:'d| would) like (?:you )?to |i want (?:you )?to |i need (?:you )?to )(?=\S)/);
const CAN_I_LEAD = keep(/^(?:can|could|may) i (?:please )?(?=\S)/);
const POLITE_TAIL = keep(/(?<=\S)(?: please| thanks| thank you)+$/);
const NAME_TAIL = keep(new RegExp(`(?<=\\S) ${CLAUDE}$`));
/** Not after a single word: "what now" asks what comes next, it is not "what". */
const NOW_TAIL = keep(/(?<=\S \S+) now$/);
/** "My answer is stop": the words after it are an answer to pass on exactly, never a command. */
const ANSWER_LEAD = /^(?:(?:my|the) (?:answer|reply) is|answer with|reply with)[,:]? +(?=\S)/i;

const MAX_READINGS = 12;

/**
 * The utterance as heard, then with the words around a command left off: a leading "claude",
 * "okay" or "could you", a trailing "please" or "claude". So "Claude, read my messages" and
 * "could you read my messages please" are still commands. `strict` keeps to the wrappers that
 * are safe while the words may be an answer to pass on ("I want to stop" is an answer).
 */
function readings(text: string, strict = false): Reading[] {
  const leads: Array<[RegExp, boolean]> = strict
    ? [[SPOKEN_ADDRESS, false], [PLEASE_LEAD, false], [CAN_YOU_LEAD, true]]
    : [[SPOKEN_ADDRESS, false], [ASK_LEAD, true], [FILLER_LEAD, false], [PLEASE_LEAD, false], [CAN_YOU_LEAD, true], [WISH_LEAD, true], [CAN_I_LEAD, true]];
  const tails = strict ? [POLITE_TAIL] : [POLITE_TAIL, NAME_TAIL, NOW_TAIL];
  const out: Reading[] = [{ text, start: 0, end: text.length, asked: false }];
  const add = (start: number, end: number, asked: boolean, own: boolean) => {
    if (end > start && out.length < MAX_READINGS && !out.some((o) => o.start === start && o.end === end)) {
      out.push({ text: text.slice(start, end), start, end, asked, ...(own ? { own } : {}) });
    }
  };
  for (let i = 0; i < out.length; i += 1) {
    const reading = out[i]!;
    for (const [lead, asked] of leads) {
      const m = lead.exec(reading.text);
      if (m) add(reading.start + m[0].length, reading.end, reading.asked || asked, Boolean(reading.own) || lead === CAN_I_LEAD);
    }
    for (const tail of tails) {
      const m = tail.exec(reading.text);
      if (m) add(reading.start, reading.start + m.index, reading.asked, Boolean(reading.own));
    }
  }
  return out;
}

/** The command in one reading of the utterance, or null when that reading is not a command. */
function commandIn(reading: Reading, normalized: string, original: string): Command | null {
  const text = reading.text;
  if (THANKS.test(text)) return { type: 'stop', thanks: true };
  if (STOP.test(text)) return { type: 'stop' };
  if (SKIP.test(text)) return { type: 'skip', text: original };
  if (REPEAT.test(text)) return { type: 'repeat' };
  // "Can you help me" opens a conversation; "help" asks what the skill can do.
  if (!reading.asked && HELP.test(text)) return { type: 'help' };
  if (CONTINUE.test(text)) return { type: 'continue', text: original };

  if (READ_AGAIN.test(text)) return { type: 'read', again: true };
  for (const pattern of READ) {
    const m = pattern.exec(text);
    if (m) return { type: 'read', again: Boolean(m.groups?.again) || /again$/.test(text) };
  }
  for (const pattern of NEW) if (pattern.test(text)) return { type: 'new' };
  for (const pattern of STATUS) if (pattern.test(text)) return { type: 'status' };

  if (MODEL_RESET.test(text)) return { type: 'model', choice: 'default' };
  for (const pattern of MODEL) {
    const choice = pattern.exec(text)?.groups?.choice;
    if (choice) return { type: 'model', choice: MODEL_WORDS[choice]! };
  }

  for (const pattern of NOTE_EMPTY) {
    const m = pattern.exec(text);
    if (m) return emptyNote(labelFor(m.groups?.who));
  }
  // "Can I leave a note for the mailman" asks about leaving one; "can I leave a note" asks to dictate.
  if (reading.own) return null;
  for (const pattern of NOTE) {
    const m = pattern.exec(text);
    const body = m?.groups?.text?.trim();
    if (!m || !body) continue;
    const label = labelFor(m.groups?.who);
    if (NO_NOTE_BODY.test(body)) return emptyNote(label);
    // The note is what was said, not the lower-case, unpunctuated text the patterns are matched on.
    const said = text.endsWith(body) ? asSaid(original, normalized, reading.end - body.length, reading.end) : null;
    return { type: 'note', text: tidyNote(said ?? body, label), ...(label ? { label } : {}) };
  }
  return null;
}

const emptyNote = (label: string): Command => ({ type: 'note', text: '', ...(label ? { label } : {}) });

export function parseCommand(raw: string): Command {
  const original = String(raw ?? '').trim();
  const text = normalize(original);
  if (!text) return { type: 'chat', text: '' };
  for (const reading of readings(text)) {
    const command = commandIn(reading, text, original);
    if (command) return command;
  }
  return { type: 'chat', text: original.replace(ADDRESS_PREFIX, '') };
}

/** True for words that should end the session even while a question is waiting for an answer. */
export function isHardStop(raw: string): boolean {
  return readings(normalize(raw), true).some((reading) => HARD_STOP.test(reading.text));
}

/** True when the user declines to answer a waiting question for now. */
export function isSkip(raw: string): boolean {
  return readings(normalize(raw), true).some((reading) => SKIP.test(reading.text));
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
  const samples = ['hey claude could you tell me what the weather is like please', 'Okay, take a note: the budget is $3.5 million, Claude'];
  for (let run = 0; run < 2; run++) {
    for (const sample of samples) {
      for (const pattern of PATTERNS) pattern.test(sample);
      parseCommand(sample);
      isHardStop(sample);
      isSkip(sample);
      isEmptyNote(sample);
      explicitAnswer(sample);
      modelChoice(sample);
    }
  }
}
