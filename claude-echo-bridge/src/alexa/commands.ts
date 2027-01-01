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
  /** `vague` is set when the words name nothing ("read them"): after a question from Claude they are its answer. */
  | { type: 'read'; again: boolean; vague?: boolean }
  /** `label` is set when the note names a Claude, also while `text` is still empty. */
  | { type: 'note'; text: string; label?: string }
  | { type: 'new' }
  /** `vague` is set when the words would do as well for a pick among things Claude listed ("use the fast one", "go with opus"). */
  | { type: 'model'; choice: string; vague?: boolean }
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
  "stop|stop it|stop that|stop talking|cancel|exit|quit|end|close|goodbye|good bye|bye|bye bye|good night|goodnight|see you|see you later|talk to you later|i'm done|im done|i am done|i'm finished|i am finished|we're done|we are done|all done|finished|that's all|thats all|that is all|that's all i need|that's all i needed|that's it|thats it|that'll be all|that will be all|that'll do|that's everything|that is everything|that's enough|that is enough|enough|no more|never ?mind|nothing|nothing else|no|nope|(?:no )+stop|stop stop(?: stop)?|gotta go|i gotta go|i have to go|i've got to go|no (?:thanks|thank you)(?: that's all| that is all| that will be all)?|no nothing|no that's all|no that's it|i'm good|i am good|no i'm good|no i am good|we're finished|we are finished|shut up|be quiet|quiet|go away|done|end (?:the |this )?(?:conversation|session)|(?:exit|close|quit|leave) (?:the )?(?:bridge|claude bridge|skill)";
/** "Just stop" is a command. "Just finished" and "just enough" are answers. */
const JUST = 'just(?! (?:finished|done|enough)\\b)';
const STOP = re(`(?:ok |okay |alexa |please |${JUST} )?(?:${STOP_WORDS})(?: now| please| claude| thanks| thank you| for now| for today| for tonight)?`);
const THANKS = re(
  "(?:ok |okay |great |perfect |cool )?(?:(?:thanks|thank you|thanks a lot|thank you very much|cheers)(?: claude| so much)?(?: that's all| thats all| that is all| that's it| that will be all| bye| goodbye| good night)?|that's all thanks|thats all thanks|that's all thank you)",
);
/** Words that end the session even while a question is waiting for an answer. */
const HARD_STOP = re(
  `(?:ok |okay |alexa |please |${JUST} )?(?:stop|stop it|stop that|stop talking|stop stop(?: stop)?|cancel|exit|quit|goodbye|good bye|bye|bye bye|never ?mind|shut up|be quiet|go away)(?: now| please| claude| thanks| thank you| for now)?`,
);

const MSG = '(?:messages?|notifications?)';
/** "Yes, read them": the yes belongs to the command. */
const YES = '(?:(?:yes|yeah|yep|sure)(?: please)? )?';
const ALOUD = '(?: to me| for me| out| out loud| aloud)?';
const READ = [
  re(`${YES}(?:go ahead and )?(?:let me )?(?:read|check|play|get|hear|show|give|tell)(?: me)?(?: out)?(?: for)?(?: the rest of)?(?: my| the| any| all| all my| all the| all of my)?(?: new| unread| latest| last| next)? ${MSG}${ALOUD}(?<again> again| one more time| once more)?`),
  re(`(?:do i have |have i got |are there |is there |do you have |have you got |got )?(?:any |some |a |my )?(?:new |unread |more |next )?${MSG}(?: for me| waiting| waiting for me)?`),
  re("(?:check|read|open)(?: my| the)? inbox|(?:my )?inbox|what(?:'s| is) in my inbox"),
  re(`what(?:'s| is| are)? (?:my (?:new )?${MSG}|the ${MSG}|new|the latest|waiting(?: for me)?)`),
  re(`what ${MSG} (?:do i have|are there|have i got|are waiting)`),
  // "What did Claude Code say" is about a message. "What did he say" is a follow-up for Claude.
  re(`what did (?:${OTHER_CLAUDES}|${CLAUDE}) (?:say|want|send)|what did i miss|what have i missed`),
  re(`did (?:${OTHER_CLAUDES}|${CLAUDE}) (?:say (?:anything|something)|leave (?:me )?(?:a message|any messages|a note|anything)|send (?:me )?(?:a message|any messages|anything)|message me)`),
  re('did (?:anyone|anybody|someone) (?:leave (?:me )?(?:a message|any messages|a note|anything)|send (?:me )?(?:a message|any messages|anything)|message me)'),
  re(`has (?:${OTHER_CLAUDES}) (?:finished|replied|answered|said anything)`),
  re(`(?:is there |do you have |have you got |do i have |got )?anything (?:new|waiting|for me|waiting for me)(?: for me)?|what do you have for me|any updates(?: from (?:${OTHER_CLAUDES}|${CLAUDE}))?|what's new|whats new|what is new`),
  re(`${YES}(?:go ahead and )?(?:read|play) (?:that message|the messages?)(?: all)?${ALOUD}(?<again> again| one more time| once more)?`),
];
/** "Read them" names nothing. "Read it" answers an offer from Claude ("want me to read it?"), so it is not here at all. */
const READ_THEM = re(`${YES}(?:go ahead and )?(?:read|play) (?:them|those|the next ones?)(?: all)?${ALOUD}(?<again> again| one more time| once more)?`);
const READ_AGAIN = re(`(?:repeat|replay) (?:my |the )?(?:last |latest )?${MSG}`);

const NOTE_NOUN = '(?:a |an |another )?(?:quick |voice |new )?(?:note|message|memo|reminder)';
/** "That" as a link word ("a note that the gate is open"), not as what the note is about ("that is wrong"). */
const HELPING_VERB = '(?:is|was|are|were|will|would|should|can|could|has|had|have|does|did|may|might|must)';
const THAT = `that(?!\\s+(?:${HELPING_VERB}\\b|(?:${HELPING_VERB}|wo|ca|do)n['’‘]t\\b))`;
/** "To" as a link word ("tell Cowork to draft it"), not the start of "to-do list", however that was written. */
const TO = 'to(?![^a-z0-9]+do lists?\\b)';
const SAYING = `(?: that says| ${THAT}| saying| to say| which says)`;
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
/** "Note that ..." said as a command. After "I'd like to", it is a turn of phrase ("I'd like to note that I disagree"). */
const NOTE_THAT = re(`note (?:${THAT} |(?=that ))(?<text>.+)`);
// "note buy milk" is a note; "note taking apps" and "note the difference between ..." are questions.
const NOTE_BARE = re(`note (?!(?:to self|that|down|this down|it down|the differences?)\\b)${NOT_A_KIND_OF_NOTE}(?<text>.+)`);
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
  re(`(?:write|jot|note)(?: this| that| it)? down(?: for me)? (?:${NOTE_NOUN} )?(?:${THAT} )?(?<text>.+)`),
  re(`take this down(?: for me)? (?!a notch\\b)(?:${THAT} )?(?<text>.+)`),
  re(`(?:new|another) (?:voice )?(?:note|memo) ${NOT_A_KIND_OF_NOTE}(?<text>.+)`),
  re(`note to self(?: ${THAT})? (?<text>.+)`),
  NOTE_THAT,
  NOTE_BARE,
  re(`(?:tell|remind|let|message|ping) (?<who>${ADDRESSEE})(?: know)?(?: ${THAT}| ${TO})? (?<text>.+)`),
  // "ask claude ..." is a question for the voice itself; "ask claude code to ..." is a note. An "if"
  // stays in it: "ask Claude Code if the tests pass" without it would say that they do.
  re(`ask (?<who>${OTHER_CLAUDES})(?: ${THAT}| ${TO})? (?<text>.+)`),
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
  // "Tell Claude Code", "I want to ask Cowork something": who it is for is known, the note is still to come.
  re(`(?:tell|remind|message|ping) (?<who>${A_CLAUDE}|${OTHER_CLAUDES})(?: to| that| something)?`),
  re(`ask (?<who>${OTHER_CLAUDES})(?: to| that| something| a question)?`),
  re(`let (?<who>${A_CLAUDE}|${OTHER_CLAUDES}) know(?: that| something)?`),
];
const OTHER_CLAUDE = re(OTHER_CLAUDES);
/** A note with nothing in it yet: "take a note please", "make a note of that for me", "take a note Claude". */
const NO_NOTE_BODY = re(
  `(?:please|thanks|thank you|now|to|saying|something|a question|(?:of )?(?:that|this|it)(?: for (?:me|later|now))?|for (?:me|later|now)|(?:(?:for|to) )?(?:my |the )?${CLAUDE})(?: please)?`,
);

const NEW = [
  re('(?:start |begin |open )?(?:a |an |another )?(?:new|fresh|different) (?:conversation|chat|topic|start|session|subject)|another (?:conversation|chat|topic|session|subject)'),
  re('start over|start again|start from scratch|begin again|restart|fresh start|reset|clean slate'),
  // "Forget it" and "forget that" are ways of saying never mind, so only the conversation itself counts.
  re('(?:forget|clear|reset|wipe|erase|delete)(?: all| about)? (?:everything|(?:the |this |our |my )?(?:conversation|chat|history|chat history|conversation history)|your memory)'),
];
const CONTINUE = re(
  "(?:(?:please|ok|okay|yes|yeah|yep|sure|so) ){0,2}(?:do )?(?:continue|continue on|continue reading|go on|go on then|keep going|keep reading|keep talking|carry on|go ahead|the rest|the rest of it|and the rest|read the rest|hear the rest|give me the rest|read on|read more|say more|say the rest|tell me the rest|what's the rest|what is the rest|finish|finish that|finish it|more|tell me more|next|next part|the next part|next one|next bit|and|and then|then what|what else|is it ready|is that ready|is the answer ready|is it done|is it done yet|are you done|are you done yet|are you finished|have you finished|are you ready|ready|i'm ready|i am ready)(?: please)?",
);
const REPEAT = re(
  "(?:please |can you |could you |sorry )?(?:repeat|repeat that|repeat it|repeat the last thing|repeat the question|repeat the answer|say that again|say it again|say again|say that one more time|say it one more time|say the question again|read it again|read that again|play it again|play that again|tell me again|ask me again|ask again|again|once more|one more time|what did you say|what did you just say|what was that|what was the question|what's the question|what is the question|what|sorry|sorry what|pardon|pardon me|excuse me|huh|come again|i didn't catch that|i did not catch that|i didn't hear that|i did not hear that|i didn't hear you|i did not hear you|i didn't get that|i missed that)(?: please)?",
);
const STATUS = [
  re("(?:(?:give me|check|show me|what's|what is) )?(?:the |your )?(?:bridge |connection )?status(?: report)?"),
  re('(?:what|which) model (?:are you|is this|are you using|am i talking to|are you running|do you use|am i using|are we using)(?: on| using)?|who am i talking to'),
  re('are you (?:connected|working|online|there|still there)'),
  re("what(?:'s| is) (?:your|the)(?: bridge)? status"),
  re('is the bridge (?:working|connected|online|up|on)'),
  re('(?:which|what) (?:claude|version) (?:is this|are you|am i talking to)'),
];
const HELP = re(
  // "What can I do", "what should I say" and "how do I answer" are things people ask Claude about
  // their day. The handler takes them as a call for help while it waits for an answer or a note.
  'help|help me|i need help|what can you do(?: for me)?|what can i (?:say|ask)(?: you| to you)?|how does this work|how do i (?:use (?:this|you)|leave a (?:note|message)|read my messages|answer (?:a|the|that) question|change (?:the )?model)|what are the commands|what commands are there|what commands can i use|list (?:the )?commands|commands|instructions',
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
/** "Default" means the model by itself. The others only with "model" or "one": "back to normal" is about something else. */
const MODEL_DEFAULTS: Record<string, string> = { default: 'default', normal: 'default', usual: 'default', regular: 'default', standard: 'default' };
const MODEL_WORDS: Record<string, string> = { ...MODEL_NAMES, ...MODEL_TRAITS, ...MODEL_DEFAULTS };

const oneOf = (words: Record<string, string>) => `(?:${Object.keys(words).join('|')})`;
const SET_MODEL = '(?:set|change|switch)(?: the)? models? to';
const MODEL_VERB = `(?:use|switch to|switch back to|go back to|back to|change back to|switch|change to|talk to|let me talk to|${SET_MODEL})`;
/** "Try" and "go with" choose among anything ("go with the cheapest"), so they are about the model only when one is named. */
const LOOSE_VERB = '(?:try|go with)';
const MODEL_TAIL = '(?: instead| again| from now on| for now| for this)?(?: please)?';
/** Words that can hardly be about anything but the model: its name, or the word "model". */
const MODEL = [
  // By name: "use haiku", "switch to the sonnet model". With "a" or "the" and no "model", a haiku,
  // a sonnet, a fable and an opus are things to write: "use a sonnet instead".
  re(`${MODEL_VERB}(?: claude)? (?<choice>${oneOf(MODEL_NAMES)})(?: model| one| version)?${MODEL_TAIL}`),
  re(`${MODEL_VERB} (?:the|a) (?<choice>${oneOf(MODEL_NAMES)}) (?:model|one|version)${MODEL_TAIL}`),
  // With the word "model": "use the fast model", "go with the usual model".
  re(`(?:${MODEL_VERB}|${LOOSE_VERB})(?: claude| the| a| your)? (?<choice>${oneOf(MODEL_WORDS)}) model${MODEL_TAIL}`),
  re(`${MODEL_VERB}(?: the| your)? (?<choice>default)(?: one)?${MODEL_TAIL}`),
  // "Set the model to the fastest" has said "model" already.
  re(`${SET_MODEL}(?: the| a| your)? (?<choice>${oneOf(MODEL_WORDS)})(?: model| one| version)?${MODEL_TAIL}`),
];
/**
 * Words that would do as well for a pick among things Claude listed: "use the fast one", "use the
 * cheapest", "go with opus". They choose the model, unless Claude has just asked something.
 */
const MODEL_VAGUE = [
  re(`${MODEL_VERB}(?: the| a)? (?<choice>${oneOf(MODEL_TRAITS)}) one${MODEL_TAIL}`),
  // A superlative needs no noun: "use the fastest".
  re(`${MODEL_VERB} the (?<choice>smartest|fastest|quickest|cheapest|strongest|most capable)${MODEL_TAIL}`),
  // Not "the regular one" or "the standard one": a coffee, a size, a plan.
  re(`${MODEL_VERB}(?: the| your)? (?<choice>normal|usual) one${MODEL_TAIL}`),
  re(`${LOOSE_VERB}(?: claude)? (?<choice>${oneOf(MODEL_NAMES)})(?: one| version)?${MODEL_TAIL}`),
  // Not "try a haiku version": that asks for a poem.
  re(`${LOOSE_VERB} the (?<choice>${oneOf(MODEL_NAMES)}) (?:one|version)${MODEL_TAIL}`),
];
const MODEL_RESET = re('reset (?:the |your )?model');

/** Maps a spoken model word ("the fast one", "sonnet") to opus | sonnet | haiku | fable | default. */
export function modelChoice(spoken: string): string | null {
  const key = normalize(spoken)
    .replace(/^(?:the|a|claude) /, '')
    .replace(/ (?:model|one|version)$/, '');
  return Object.hasOwn(MODEL_WORDS, key) ? MODEL_WORDS[key]! : null;
}

/**
 * Whether the slot of Alexa's own model intent names a model plainly. Only the slot arrives:
 * "haiku" from "use haiku", "fast" from "use the fast model", "the fast one" from "use the fast
 * one". A bare model word counts, because that is what the samples with "model" leave there. With
 * anything around it the words are read as "use <words>", so "the best" and "the second one" name
 * no model: they would do as well for a pick among things Claude listed.
 */
export function namesModel(slot: string): boolean {
  const words = normalize(slot);
  if (!words) return false;
  if (Object.hasOwn(MODEL_WORDS, words)) return true;
  const said = parseCommand(`use ${words}`);
  return said.type === 'model' && !said.vague;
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

/** Punctuation that ends what came before, so it is never the start of a note: "take a note: buy milk". */
const BREAKS = ',;:–—';
/** What is left off the end of a note. */
const TRAILERS = ',;:–—-';
/** A letter or a number in any script. */
const WORDLIKE = /[\p{L}\p{N}]/u;
/** What a note can begin with when it is glued to the command: a letter, a number or a currency sign. */
const NOTE_START = /[\p{L}\p{N}\p{Sc}]/u;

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
  // Characters the patterns never see still belong to the word they are attached to: the "É" of
  // "Émile", the "$" of "$5", the point of ".5". They are taken back up to the word before.
  let before = start - 1;
  while (before >= 0 && map.at[before]! >= from) before -= 1;
  const floor = before >= 0 ? map.at[before]! + 1 : 0;
  const ceiling = end < map.at.length ? map.at[end]! : raw.length;
  const space = (i: number) => /\s/.test(raw[i]!);
  for (;;) {
    const first = from;
    while (from > floor && !BREAKS.includes(raw[from - 1]!) && !space(from - 1)) from -= 1;
    // Unless they are glued to the last word of the command: "a note...buy milk", "a note/buy milk".
    // Then the note begins at its first letter, number or currency sign: "a note.$5", "a note.Émile".
    if (from === floor && floor > 0) {
      while (from < first) {
        const ch = String.fromCodePoint(raw.codePointAt(from)!);
        if (NOTE_START.test(ch)) break;
        from = Math.min(first, from + ch.length);
      }
      break;
    }
    // A whole word of such characters ("½ cup", "東京 trip") is part of the note too.
    let gap = from;
    while (gap > floor && space(gap - 1)) gap -= 1;
    let word = gap;
    while (word > floor && !space(word - 1)) word -= 1;
    if (word === gap || (word === floor && floor > 0) || !WORDLIKE.test(raw.slice(word, gap))) break;
    from = word;
  }
  for (;;) {
    while (to < ceiling && !space(to)) to += 1;
    let gap = to;
    while (gap < ceiling && space(gap)) gap += 1;
    let word = gap;
    while (word < ceiling && !space(word)) word += 1;
    if (word === gap || !WORDLIKE.test(raw.slice(gap, word))) break;
    to = word;
  }
  while (to > from && (TRAILERS.includes(raw[to - 1]!) || space(to - 1))) to -= 1;
  return raw.slice(from, to).trim() || null;
}

function labelFor(who: string | undefined): string {
  const target = who ? normalize(who) : '';
  if (/code|coat/.test(target)) return NOTE_LABELS.code;
  if (/co ?work/.test(target)) return NOTE_LABELS.cowork;
  return '';
}

const LINK_WORD = keep(new RegExp(`^(?:${THAT}|${TO}|saying|of(?! course\\b))\\s+`, 'i'));

function tidyNote(text: string, label: string): string {
  // A link word left over from the command goes; "that is wrong", "to do list" and "of course" stay whole.
  const body = text.trim().replace(LINK_WORD, '');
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
  /** Read without a leading "I'd like to" or "let's". */
  wish?: boolean;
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
/** Not the "uh" of "uh huh", which is a yes, nor the "just" of "just finished". */
const FILLER_LEAD = keep(new RegExp(`^(?:ok|okay|um|uh(?! huh\\b)|er|erm|alexa|${JUST}|i said) (?=\\S)`));
const PLEASE_LEAD = keep(/^please (?=\S)/);
const CAN_YOU_LEAD = keep(/^(?:can|could|will|would) you (?:please )?(?=\S)/);
const WISH_LEAD = keep(/^(?:(?:can|could) we (?:please )?|let's |lets |let us |you can |i(?:'d| would) like (?:you )?to |i want (?:you )?to |i need (?:you )?to )(?=\S)/);
const CAN_I_LEAD = keep(/^(?:can|could|may) i (?:please )?(?=\S)/);
const POLITE_TAIL = keep(/(?<=\S)(?: please| thanks| thank you)+$/);
const NAME_TAIL = keep(new RegExp(`(?<=\\S) ${CLAUDE}$`));
/** Not after a single word: "what now" asks what comes next, it is not "what". */
const NOW_TAIL = keep(/(?<=\S \S+) now$/);
/** "My answer is stop": the words after it are an answer to pass on exactly, never a command. */
const ANSWER_LEAD = /^(?:(?:ok|okay|um|uh|er|so|well|alexa|claude)[,.]? +){0,3}(?:(?:my|the) (?:answer|reply) is|answer with|reply with)[,:]? +(?=\S)/i;
/** The end of what was left off in front of a reading, when it was the speaker's own wish. */
const SELF_WISH = keep(/(?:^| )i(?:'d like| would like| want| need) to $/);
/** Sayings that only look like a command. */
const IDIOM = re('you can say that again');
/**
 * Asked while the bridge waits for an answer or for the words of a note, these ask how that works.
 * At any other time they are for Claude ("what should I say" about a speech or a difficult talk).
 * Only small words may stand around them. With "I said" or "can you" in front, or with more words
 * behind ("what should I say to her"), they are an answer or a note to pass on.
 */
const UNSURE = re(
  `(?:(?:ok|okay|um|uh|er|erm|hmm|so|well|wait|sorry|alexa|please|(?:hey |hi |hello )?${CLAUDE}|ask ${CLAUDE}) )*` +
    '(?:what (?:do|should|can|shall) i (?:say|do|answer)|how do i (?:answer|reply|respond))(?: now| here)?' +
    `(?: please| thanks| thank you| ${CLAUDE})*`,
);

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
  const add = (start: number, end: number, from: Reading, lead?: RegExp, asked = false) => {
    if (end > start && out.length < MAX_READINGS && !out.some((o) => o.start === start && o.end === end)) {
      const own = Boolean(from.own) || lead === CAN_I_LEAD;
      const wish = Boolean(from.wish) || lead === WISH_LEAD;
      out.push({ text: text.slice(start, end), start, end, asked: from.asked || asked, ...(own ? { own } : {}), ...(wish ? { wish } : {}) });
    }
  };
  for (let i = 0; i < out.length; i += 1) {
    const reading = out[i]!;
    for (const [lead, asked] of leads) {
      const m = lead.exec(reading.text);
      if (m) add(reading.start + m[0].length, reading.end, reading, lead, asked);
    }
    for (const tail of tails) {
      const m = tail.exec(reading.text);
      if (m) add(reading.start, reading.start + m.index, reading);
    }
  }
  return out;
}

/** The command in one reading of the utterance, or null when that reading is not a command. */
function commandIn(reading: Reading, normalized: string, original: string): Command | null {
  const text = reading.text;
  // "Can I cancel" and "can I start over" ask about it. Claude answers, and nothing is ended or wiped.
  const asksOnly = Boolean(reading.own);
  if (THANKS.test(text)) return { type: 'stop', thanks: true };
  if (!asksOnly && STOP.test(text)) return { type: 'stop' };
  if (!asksOnly && SKIP.test(text)) return { type: 'skip', text: original };
  if (REPEAT.test(text)) return { type: 'repeat' };
  // "Can you help me" opens a conversation; "help" asks what the skill can do.
  if (!reading.asked && HELP.test(text)) return { type: 'help' };
  if (CONTINUE.test(text)) return { type: 'continue', text: original };

  if (READ_AGAIN.test(text)) return { type: 'read', again: true };
  for (const pattern of READ) {
    const m = pattern.exec(text);
    if (m) return { type: 'read', again: Boolean(m.groups?.again) || /again$/.test(text) };
  }
  const them = READ_THEM.exec(text);
  if (them) return { type: 'read', again: Boolean(them.groups?.again), vague: true };
  // "I want to forget everything" is about the speaker. "Forget everything" is an order, and so is "I want you to".
  const wishful = text.startsWith('forget ') && SELF_WISH.test(normalized.slice(0, reading.start));
  if (!asksOnly && !wishful) for (const pattern of NEW) if (pattern.test(text)) return { type: 'new' };
  for (const pattern of STATUS) if (pattern.test(text)) return { type: 'status' };

  if (MODEL_RESET.test(text)) return { type: 'model', choice: 'default' };
  for (const pattern of MODEL) {
    const choice = pattern.exec(text)?.groups?.choice;
    if (choice) return { type: 'model', choice: MODEL_WORDS[choice]! };
  }
  for (const pattern of MODEL_VAGUE) {
    const choice = pattern.exec(text)?.groups?.choice;
    if (choice) return { type: 'model', choice: MODEL_WORDS[choice]!, vague: true };
  }

  for (const pattern of NOTE_EMPTY) {
    const m = pattern.exec(text);
    if (m) return emptyNote(labelFor(m.groups?.who));
  }
  for (const pattern of NOTE) {
    // "I'd like to note that I disagree" is said to Claude.
    if (reading.wish && (pattern === NOTE_THAT || pattern === NOTE_BARE)) continue;
    const m = pattern.exec(text);
    const body = m?.groups?.text?.trim();
    if (!m || !body) continue;
    // "Can I leave a note for the mailman" asks about leaving one. Only a note for one of the
    // user's other Claudes is dictation here: "can I leave a note for Cowork saying ...".
    if (reading.own && !(m.groups?.who && OTHER_CLAUDE.test(m.groups.who))) continue;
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
  const all = readings(text);
  // A saying is no command, whatever stands around it: "you can say that again, please".
  if (!all.some((reading) => IDIOM.test(reading.text))) {
    for (const reading of all) {
      const command = commandIn(reading, text, original);
      if (command) return command;
    }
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

/** True for "what should I say?" and the like, with or without an "okay" in front or a "please" behind. */
export function isUnsure(raw: string): boolean {
  return UNSURE.test(normalize(raw));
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
      isUnsure(sample);
      explicitAnswer(sample);
      modelChoice(sample);
    }
  }
}
