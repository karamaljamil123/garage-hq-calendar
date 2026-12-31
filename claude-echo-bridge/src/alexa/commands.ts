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

function re(source: string): RegExp {
  return new RegExp(`^(?:${source})$`, 'i');
}

const STOP = re(
  "(?:ok |okay |alexa |please )?(?:stop|cancel|exit|quit|end|close|goodbye|good bye|bye|bye bye|i'm done|im done|i am done|we're done|that's all|thats all|that is all|that's it|thats it|that'll be all|never ?mind|nothing|nothing else|no|nope|no thanks|no thank you|shut up|be quiet|go away|done)(?: now| please| claude| thanks| thank you| for now)?",
);
const THANKS = re("(?:ok |okay |great |perfect |cool )?(?:thanks|thank you|thanks a lot|thank you very much|cheers|that's all thanks|thats all thanks|thanks that's all|thank you that's all|thanks bye|thank you bye)(?: claude| so much)?");
const READ = [
  re('(?:please )?(?:read|check|play|get|hear|show|give)(?: me)?(?: out)?(?: my| the| any| all my)?(?: new| unread| latest)? messages?(?<again> again)?'),
  re('(?:do i have |have i got |are there |is there )?(?:any |some |a )?(?:new |unread )?messages?(?: for me| waiting)?'),
  re(`what(?:'s| is| are)? (?:my (?:new )?messages|new|the latest|waiting(?: for me)?)`),
  re(`what (?:messages do i have|did (?:${CLAUDE}|${CLAUDE} code|cowork|they|it|he|she) (?:say|want|send)|did i miss|have i missed)`),
  re("anything new|any news|what's new|whats new"),
  re('(?:read|play|say) (?:them|those|it|that message|the messages?)(?<again> again)?'),
];
/** Sessions the user can only mean as "one of my other Claudes", never the voice they are talking to. */
const OTHER_CLAUDES = `(?:(?:my |the |all my |all the )?${CLAUDE} (?:code|coat|cowork|co work|desktop|chat)|(?:my|the|all my|all the) ${CLAUDE}|cowork|co work|my assistants?|my agents?|the agents?)`;
const NOTE = [
  re(`(?:please )?(?:take|make|leave|send|save|add|write|record|jot)(?: me| down)? (?:a |an |another )?(?:quick |voice |new )?(?:note|message|memo|reminder)(?: (?:for|to) (?<who>${ADDRESSEE}))?(?: that| saying| to say| which says)?[\\s:,]+(?<text>.+)`),
  re('note(?: to self)?(?: that)? (?<text>.+)'),
  re(`(?:please )?(?:tell|remind|let|message|ping) (?<who>${ADDRESSEE})(?: know)?(?: that| to)? (?<text>.+)`),
  // "ask claude ..." is a question for the voice itself; "ask claude code to ..." is a note.
  re(`(?:please )?ask (?<who>${OTHER_CLAUDES})(?: that| to| if| whether)? (?<text>.+)`),
  re('remember(?: that| this)? (?<text>.+)'),
];
/** Leading "hey claude", "ask claude" and the like are just ways of addressing the voice. */
const ADDRESS_PREFIX = new RegExp(`^(?:(?:hey|hi|ok|okay|ask|yo) ${CLAUDE}|claude)[,:]? (?=\\S)`, 'i');
const HARD_STOP = re("(?:ok |okay |alexa |please )?(?:stop|cancel|exit|quit|goodbye|good bye|bye|bye bye|never ?mind|shut up|be quiet|go away)(?: now| please| claude| thanks| thank you| for now)?");
const NOTE_EMPTY = re('(?:please )?(?:take|make|leave|send|save|add|write|record)(?: me| down)? (?:a |an |another )?(?:quick |voice |new )?(?:note|message|memo|reminder)(?: (?:for|to) ' + ADDRESSEE + ')?');
const NEW = [
  re('(?:start |begin |open )?(?:a |an |another )?(?:new|fresh|different) (?:conversation|chat|topic|start|session|subject)'),
  re('(?:start over|start again|start from scratch|fresh start|reset|clean slate)'),
  re('(?:forget|clear|reset|wipe|erase)(?: all| about)?(?: that| this| it| everything| the conversation| this conversation| our conversation| the chat| the history| your memory)'),
];
const MODEL = re(
  '(?:please )?(?:use|switch to|switch|change to|go to|talk to|let me talk to|i want|set(?: the)? model to|change(?: the)? model to|switch(?: the)? model to)(?: the| a)? (?<choice>[a-z ]{2,30}?)(?: model| one| version)?(?: please)?',
);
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

const MODEL_WORDS: Record<string, string> = {
  opus: 'opus',
  'opus five': 'opus',
  smart: 'opus',
  'the smart one': 'opus',
  smartest: 'opus',
  best: 'opus',
  default: 'default',
  normal: 'default',
  usual: 'default',
  sonnet: 'sonnet',
  sonet: 'sonnet',
  sonic: 'sonnet',
  balanced: 'sonnet',
  middle: 'sonnet',
  haiku: 'haiku',
  'hi coo': 'haiku',
  'high coo': 'haiku',
  haikou: 'haiku',
  fast: 'haiku',
  faster: 'haiku',
  fastest: 'haiku',
  quick: 'haiku',
  quicker: 'haiku',
  cheap: 'haiku',
  fable: 'fable',
  'most capable': 'fable',
  strongest: 'fable',
};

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

export function parseCommand(raw: string): Command {
  const original = String(raw ?? '').trim();
  const text = normalize(original);
  if (!text) return { type: 'chat', text: '' };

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

  const model = MODEL.exec(text);
  if (model?.groups?.choice) {
    const choice = modelChoice(model.groups.choice);
    if (choice) return { type: 'model', choice };
  }

  if (NOTE_EMPTY.test(text)) return { type: 'note', text: '' };
  for (const pattern of NOTE) {
    const m = pattern.exec(text);
    const body = m?.groups?.text?.trim();
    if (m && body) {
      // "tell me ..." / "ask me ..." are questions for Claude, not notes.
      return { type: 'note', text: tidyNote(body, m.groups?.who) };
    }
  }

  return { type: 'chat', text: original.replace(ADDRESS_PREFIX, '') };
}

/** True for words that should end the session even while a question is waiting for an answer. */
export function isHardStop(raw: string): boolean {
  return HARD_STOP.test(normalize(raw));
}

/** True when the user declines to answer a waiting question for now. */
export function isSkip(raw: string): boolean {
  return SKIP.test(normalize(raw));
}
