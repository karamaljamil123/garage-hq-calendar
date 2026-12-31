import leadsFile from '../../alexa/leads.json';
import { MODEL_ALIASES, modelLabel, resolveModel } from '../claude/models';
import { contextTurns } from '../store/bridge-store';
import type { BridgeMeta, Deps, OutboxMessage, PendingAnswer } from '../types';
import { ago, errorMessage, skillName } from '../util';
import { type Command, NOTE_LABELS, explicitAnswer, isEmptyNote, isHardStop, isSkip, isUnsure, modelChoice, namesModel, normalize, parseCommand } from './commands';
import { count, firstSentences, plain, ssml, takeChunk, toSpeakable } from './speech';

// ---------------------------------------------------------------------------
// Wire types (only the parts of the Alexa request/response the bridge uses)
// ---------------------------------------------------------------------------

export interface AlexaSlot {
  name?: string;
  value?: string;
  resolutions?: {
    resolutionsPerAuthority?: Array<{
      status?: { code?: string };
      values?: Array<{ value?: { name?: string; id?: string } }>;
    }>;
  };
}

export interface AlexaEnvelope {
  version?: string;
  session?: {
    new?: boolean;
    sessionId?: string;
    attributes?: Record<string, unknown> | null;
    application?: { applicationId?: string };
    user?: { userId?: string };
  };
  context?: {
    System?: {
      application?: { applicationId?: string };
      user?: { userId?: string };
      apiEndpoint?: string;
      apiAccessToken?: string;
    };
  };
  request: {
    type: string;
    requestId?: string;
    timestamp?: string;
    locale?: string;
    reason?: string;
    error?: { type?: string; message?: string };
    intent?: { name?: string; slots?: Record<string, AlexaSlot> };
  };
}

export interface AlexaResponse {
  version: '1.0';
  sessionAttributes?: Record<string, unknown>;
  response: {
    outputSpeech?: { type: 'SSML'; ssml: string };
    reprompt?: { outputSpeech: { type: 'SSML'; ssml: string } };
    card?: { type: 'Simple'; title: string; content: string };
    directives?: unknown[];
    shouldEndSession?: boolean;
  };
}

/** What the next utterance should be treated as. Carried in Alexa session attributes. */
type Awaiting = { kind: 'answer'; id: string } | { kind: 'note'; label?: string };

/** What the Echo just offered, so that a bare "yes" can take it up. */
type Offer = 'continue' | 'read';

interface SessionState {
  awaiting?: Awaiting;
  /** Claude's last reply ended with a question, so a bare "no" is an answer rather than goodbye. */
  asked?: boolean;
  offer?: Offer;
}

export interface Turn {
  say: string[];
  reprompt?: string;
  end?: boolean;
  awaiting?: Awaiting;
  asked?: boolean;
  /** The turn ended by offering more ("say continue", "say read my messages"). */
  offer?: Offer;
  card?: { title: string; text: string };
  /** Leave "repeat that" pointing at the previous speech. */
  keepLastSpeech?: boolean;
  /** Do not add "by the way, you have messages waiting" to this turn. */
  noHint?: boolean;
}

export interface AlexaOptions {
  /** When the HTTP request arrived (ms). Defaults to now. */
  startedAt?: number;
  /** Total time allowed before the response must leave (ms). Alexa gives a skill 8 seconds. */
  deadlineMs?: number;
  /** Speak a short holding phrase if Claude has not finished after this long (ms). */
  holdAfterMs?: number;
}

const LEADS = new Map<string, string>(leadsFile.leads.map((l) => [l.intent, l.phrase]));
const DEFAULT_DEADLINE_MS = 6300;
const DEFAULT_HOLD_MS = 1800;
/** Longest stretch of an answer spoken in one go; the rest waits for "continue". */
const ANSWER_CHUNK = 2400;
const MESSAGE_BUDGET = 4200;
const QUESTION_TTL_MS = 24 * 60 * 60 * 1000;
/** An answer still unfinished after this long has lost its background work; stop waiting for it. */
const PENDING_LOST_MS = 45_000;
/** The unread rest of an answer is kept this long; after that "continue" is a new request. */
const PENDING_KEEP_MS = 30 * 60_000;
/** How a part of an answer ends while more of it is kept, or still being written. */
const CONTINUE_INVITE = /\s*(?:(?:There is more\. )?Say continue (?:for more|to hear the rest)\.|I'm still working on that\. Say continue in a moment\.)$/;
/** What a one-shot request ends with while messages wait. */
const WAITING_HINT = /\s*By the way, you have (?:a message|\d+ messages) waiting\. Say read my messages\.$/;
/** Most of an answer that is kept for "continue" (about five spoken stretches). */
const PENDING_CHARS = 12_000;
const CAME_UP_EMPTY = 'Sorry, I came up empty on that one. Try asking again.';

/** Makes Alexa treat the whole next utterance as free text for ChatIntent's `query` slot. */
const LISTEN = {
  type: 'Dialog.ElicitSlot',
  slotToElicit: 'query',
  updatedIntent: {
    name: 'ChatIntent',
    confirmationStatus: 'NONE',
    slots: { query: { name: 'query', confirmationStatus: 'NONE' } },
  },
};

const HELP =
  'Ask me anything and Claude will answer. Say read my messages to hear what your Claude sessions left for you. Say take a note, then your message, to leave something for them. Say new conversation to start fresh, or stop when you are done.';
const ANSWER_HELP = 'If your answer is a word like stop, cancel or skip, say: my answer is, and then the word.';
const HELP_NO_KEY =
  'Say read my messages to hear what your Claude sessions left for you, or say take a note, then your message, to leave something for them. Live answers need a Claude API key on the bridge.';

interface Ctx {
  deps: Deps;
  envelope: AlexaEnvelope;
  meta: BridgeMeta;
  userKey: string;
  state: SessionState;
  startedAt: number;
  deadlineMs: number;
  holdAfterMs: number;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function handleAlexa(
  deps: Deps,
  envelope: AlexaEnvelope,
  meta: BridgeMeta,
  options: AlexaOptions = {},
): Promise<AlexaResponse> {
  const request = envelope.request;
  const system = envelope.context?.System;
  const userId = system?.user?.userId ?? envelope.session?.user?.userId ?? 'unknown';
  const now = deps.now();

  const intentName = request.intent?.name;
  deps.waitUntil(
    deps.store.bump('alexaRequests', {
      lastAlexaAt: now,
      lastAlexaRequest: intentName ? `${request.type} ${intentName}` : request.type,
      ...(request.locale ? { locale: request.locale } : {}),
      ...(system?.apiEndpoint ? { apiEndpoint: system.apiEndpoint } : {}),
      // Alexa issues a new user id when the skill is disabled and enabled again; keep the current one.
      ...(userId !== 'unknown' && userId !== meta.ownerUserId ? { ownerUserId: userId } : {}),
    }),
  );

  const ctx: Ctx = {
    deps,
    envelope,
    meta,
    userKey: userId,
    state: readState(envelope.session?.attributes),
    // Wall-clock time: this measures how long the request has been running, not when records are stamped.
    startedAt: options.startedAt ?? Date.now(),
    deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
    holdAfterMs: options.holdAfterMs ?? DEFAULT_HOLD_MS,
  };

  let turn: Turn;
  try {
    if (request.type === 'LaunchRequest') {
      turn = await onLaunch(ctx);
    } else if (request.type === 'IntentRequest') {
      turn = await onIntent(ctx);
      turn = await withWaitingHint(ctx, turn);
    } else {
      if (request.error?.message) {
        deps.waitUntil(deps.store.recordError('alexa', `${request.error.type ?? 'error'}: ${request.error.message}`));
      }
      // SessionEndedRequest, skill events and anything else: acknowledge without speech.
      return { version: '1.0', response: {} };
    }
  } catch (err) {
    deps.waitUntil(deps.store.recordError('alexa-handler', errorMessage(err)));
    turn = { say: ['Sorry, something went wrong on the bridge. Please try again.'] };
  }

  if (!turn.keepLastSpeech && turn.say.length) {
    deps.waitUntil(deps.store.patchConversation(ctx.userKey, { lastSpeech: plain(turn.say).slice(0, 6000), lastAsked: Boolean(turn.asked) }));
  }
  return renderTurn(turn);
}

function readState(attributes: Record<string, unknown> | null | undefined): SessionState {
  const state: SessionState = {};
  const awaiting = attributes?.awaiting as { kind?: string; id?: unknown } | undefined;
  if (awaiting?.kind === 'answer' && typeof awaiting.id === 'string') state.awaiting = { kind: 'answer', id: awaiting.id };
  else if (awaiting?.kind === 'note') {
    const label = (awaiting as { label?: unknown }).label;
    state.awaiting = { kind: 'note', ...(typeof label === 'string' && KNOWN_LABELS.has(label) ? { label } : {}) };
  }
  if (attributes?.asked === true) state.asked = true;
  if (attributes?.offer === 'continue' || attributes?.offer === 'read') state.offer = attributes.offer;
  return state;
}

/** Builds the Alexa response for a turn. Unless the turn ends the session, the microphone stays open. */
export function renderTurn(turn: Turn): AlexaResponse {
  const response: AlexaResponse['response'] = { shouldEndSession: Boolean(turn.end) };
  if (turn.say.length) response.outputSpeech = { type: 'SSML', ssml: ssml(turn.say) };
  if (turn.card) {
    response.card = { type: 'Simple', title: turn.card.title.slice(0, 100), content: turn.card.text.slice(0, 4000) };
  }
  const sessionAttributes: Record<string, unknown> = {};
  if (!turn.end) {
    if (turn.reprompt) response.reprompt = { outputSpeech: { type: 'SSML', ssml: ssml([turn.reprompt]) } };
    response.directives = [LISTEN];
    if (turn.awaiting) sessionAttributes.awaiting = turn.awaiting;
    if (turn.asked) sessionAttributes.asked = true;
    if (turn.offer) sessionAttributes.offer = turn.offer;
  }
  return { version: '1.0', sessionAttributes, response };
}

// ---------------------------------------------------------------------------
// Launch: "Alexa, open Claude Bridge"
// ---------------------------------------------------------------------------

async function onLaunch(ctx: Ctx): Promise<Turn> {
  const told = await tellWaiting(ctx, false);
  if (told) return told;
  if (ctx.deps.brain.available) return { say: ['Claude here. Go ahead.'] };
  return {
    say: [`${skillName(ctx.deps.env)} is on. There are no new messages. To leave one for your Claudes, say take a note.`],
  };
}

/**
 * Reads out messages that have not been spoken yet and asks the first open question.
 * Returns null when there is nothing waiting.
 */
async function tellWaiting(ctx: Ctx, again: boolean): Promise<Turn | null> {
  const { store } = ctx.deps;
  const now = ctx.deps.now();
  const waiting = await store.listMessages({ undeliveredOnly: true });
  const expired = waiting.filter((m) => m.kind === 'question' && now - m.createdAt > QUESTION_TTL_MS);
  const order = (a: OutboxMessage, b: OutboxMessage) => Number(b.urgent) - Number(a.urgent) || a.createdAt - b.createdAt;
  let messages = waiting.filter((m) => m.kind === 'message').sort(order);
  const questions = waiting.filter((m) => m.kind === 'question' && !expired.includes(m)).sort(order);

  let replay = false;
  if (!messages.length && !questions.length && again) {
    const recent = (await store.listMessages({ limit: 20 })).filter(
      (m) => m.kind === 'message' && m.deliveredAt !== undefined && now - m.deliveredAt < QUESTION_TTL_MS,
    );
    messages = recent.slice(-3);
    // A replay has no "read my messages" for what does not fit, so keep the newest that do.
    const size = () => messages.reduce((n, m) => n + describeMessage(m, now, true, false).length, 0);
    while (messages.length > 1 && size() > MESSAGE_BUDGET) messages.shift();
    replay = messages.length > 0;
  }
  if (expired.length) await store.markDelivered(expired.map((m) => m.id));
  if (!messages.length && !questions.length) return null;

  const say: string[] = [];
  const spoken: string[] = [];
  let used = 0;
  for (const m of messages) {
    const line = describeMessage(m, now, messages.length > 1 && spoken.length === 0, spoken.length > 0);
    if (spoken.length && used + line.length > MESSAGE_BUDGET) break;
    say.push(line);
    spoken.push(m.id);
    used += line.length;
  }
  if (messages.length > 1 && spoken.length) {
    say.unshift(replay ? `Here are your last ${spoken.length} messages again.` : `You have ${count(messages.length, 'new message')}.`);
  }
  const left = messages.length - spoken.length;
  if (left > 0) say.push(`There ${left === 1 ? 'is 1 more' : `are ${left} more`}. Say read my messages to hear ${left === 1 ? 'it' : 'them'}.`);
  if (spoken.length && !replay) await store.markDelivered(spoken);

  const title = skillName(ctx.deps.env);
  const question = left > 0 ? undefined : questions[0];
  if (question) {
    return { ...askQuestion(question, say), card: cardFor(title, messages.filter((m) => spoken.includes(m.id)), question) };
  }
  if (left === 0) say.push(ctx.deps.brain.available ? 'That is everything. What would you like to ask?' : 'That is everything.');
  return { say, card: cardFor(title, messages.filter((m) => spoken.includes(m.id))), ...(left > 0 ? { offer: 'read' as const } : {}) };
}

function describeMessage(m: OutboxMessage, now: number, first: boolean, later: boolean): string {
  const from = toSpeakable(m.from) || 'Claude';
  const when = ago(m.createdAt, now);
  const lead = first ? `First, from ${from}` : later ? `Next, from ${from}` : `Message from ${from}`;
  return `${lead}, ${when}. ${toSpeakable(m.text)}`;
}

function askQuestion(question: OutboxMessage, before: string[] = []): Turn {
  const from = toSpeakable(question.from) || 'Claude';
  return {
    say: [...before, `${from} has a question for you. ${toSpeakable(question.text)}`],
    reprompt: `What should I tell ${from}? You can also say skip.`,
    awaiting: { kind: 'answer', id: question.id },
  };
}

function cardFor(title: string, messages: OutboxMessage[], question?: OutboxMessage): Turn['card'] | undefined {
  const lines = messages.map((m) => `${m.from}: ${m.text}`);
  if (question) lines.push(`${question.from} asks: ${question.text}`);
  return lines.length ? { title, text: lines.join('\n\n') } : undefined;
}

/** What is still worth hearing: messages, and questions that have not gone stale. */
function stillWaiting(waiting: OutboxMessage[], now: number): OutboxMessage[] {
  return waiting.filter((m) => m.kind !== 'question' || now - m.createdAt <= QUESTION_TTL_MS);
}

async function openQuestions(ctx: Ctx): Promise<OutboxMessage[]> {
  const now = ctx.deps.now();
  return stillWaiting(await ctx.deps.store.listMessages({ undeliveredOnly: true }), now)
    .filter((m) => m.kind === 'question')
    .sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.createdAt - b.createdAt);
}

// ---------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------

type Heard = Command | { type: 'unheard' };

function slotText(slot: AlexaSlot | undefined): string {
  return (slot?.value ?? '').trim();
}

/** The words the user said, when the intent carries them (or implies them). */
function utterance(name: string, slots: Record<string, AlexaSlot>): string | null {
  if (name === 'ChatIntent') return slotText(slots.query) || null;
  const lead = LEADS.get(name);
  if (lead) return `${lead} ${slotText(slots.query)}`.trim();
  if (NOTE_INTENTS.has(name)) return slotText(slots.note) || null;
  if (name === 'AnswerIntent') return slotText(slots.answer) || null;
  if (name === 'AMAZON.YesIntent') return 'yes';
  if (name === 'AMAZON.NoIntent') return 'no';
  if (name === 'ContinueIntent') return 'continue';
  // Commands whose words are known, so they can still be taken as an answer or as a note.
  if (name === 'AMAZON.StartOverIntent') return 'start over';
  if (name === 'SetModelIntent') return slotText(slots.model) ? `use ${slotText(slots.model)}` : null;
  return null;
}

/** Intents that carry whatever the user said, as opposed to the words of a note or an answer. */
function isFreeText(name: string): boolean {
  return name === 'ChatIntent' || LEADS.has(name);
}

function interpret(name: string, slots: Record<string, AlexaSlot>): Heard {
  if (name === 'ChatIntent') {
    const text = slotText(slots.query);
    return text ? parseCommand(text) : { type: 'unheard' };
  }
  const lead = LEADS.get(name);
  if (lead) return parseCommand(`${lead} ${slotText(slots.query)}`);
  const noteFor = NOTE_INTENTS.get(name);
  if (noteFor !== undefined) {
    const said = slotText(slots.note);
    return { type: 'note', text: isEmptyNote(said) ? '' : noteFor + sentenceCase(said), ...(noteFor ? { label: noteFor } : {}) };
  }
  switch (name) {
    case 'AnswerIntent': {
      // "My answer is ..." with no question waiting is simply something said to Claude.
      const text = slotText(slots.answer);
      return text ? { type: 'chat', text } : { type: 'unheard' };
    }
    case 'ReadMessagesIntent':
      return { type: 'read', again: false };
    case 'ReadAgainIntent':
      return { type: 'read', again: true };
    case 'ContinueIntent':
      return { type: 'continue', text: 'Please continue.' };
    case 'NewChatIntent':
    case 'AMAZON.StartOverIntent':
      return { type: 'new' };
    case 'SetModelIntent': {
      const slot = slots.model;
      const match = slot?.resolutions?.resolutionsPerAuthority?.find((r) => r.status?.code === 'ER_SUCCESS_MATCH');
      const id = match?.values?.[0]?.value?.id;
      const words = slotText(slot);
      // An empty choice makes the Echo say which models there are.
      const choice = (id && modelChoice(id)) || modelChoice(words) || '';
      // "Use the fast one" and "use the second one" name no model, whichever way Alexa passed them on.
      return { type: 'model', choice, ...(words && !namesModel(words) ? { vague: true } : {}) };
    }
    case 'StatusIntent':
      return { type: 'status' };
    case 'SkipIntent':
      return { type: 'skip' };
    case 'AMAZON.YesIntent':
      return { type: 'chat', text: 'Yes.' };
    case 'AMAZON.NoIntent':
      return { type: 'stop' };
    case 'AMAZON.RepeatIntent':
      return { type: 'repeat' };
    case 'AMAZON.HelpIntent':
      return { type: 'help' };
    case 'AMAZON.StopIntent':
    case 'AMAZON.CancelIntent':
    case 'AMAZON.NavigateHomeIntent':
      return { type: 'stop' };
    default:
      return { type: 'unheard' };
  }
}

/** Note intents, and the label each puts in front of the note so the right Claude picks it up. */
const NOTE_INTENTS = new Map<string, string>([
  ['NoteIntent', ''],
  ['NoteForCodeIntent', NOTE_LABELS.code],
  ['NoteForCoworkIntent', NOTE_LABELS.cowork],
]);
const KNOWN_LABELS = new Set<string>(Object.values(NOTE_LABELS));

const HARD_STOP_INTENTS = new Set(['AMAZON.StopIntent', 'AMAZON.CancelIntent', 'AMAZON.NavigateHomeIntent']);

async function onIntent(ctx: Ctx): Promise<Turn> {
  const name = ctx.envelope.request.intent?.name ?? '';
  const slots = ctx.envelope.request.intent?.slots ?? {};
  const said = utterance(name, slots);
  const awaiting = ctx.state.awaiting;

  // Only free speech can be a spoken "stop": the words of a note ("tell Claude Code to stop") or
  // of "my answer is cancel" are content to pass on.
  if (HARD_STOP_INTENTS.has(name) || (said && isFreeText(name) && (isHardStop(said) || closesSkill(said, skillName(ctx.deps.env))))) {
    if (awaiting?.kind === 'answer') {
      const question = await ctx.deps.store.getMessage(awaiting.id);
      if (question && question.answeredAt === undefined) {
        return { say: [`Okay. I have not answered ${toSpeakable(question.from) || 'Claude'}'s question.`], end: true };
      }
    }
    return { say: [awaiting?.kind === 'note' ? 'Okay, no note taken.' : 'Okay.'], end: true };
  }

  if (awaiting?.kind === 'answer') return onAnswer(ctx, awaiting.id, name, said);
  if (awaiting?.kind === 'note') return onNoteBody(ctx, name, said, awaiting.label ?? '');

  const freeText = said && isFreeText(name) ? said : null;
  if (ctx.envelope.session?.new) {
    const direct = await onOneShotAnswer(ctx, name, freeText, said);
    if (direct) return direct;
  }

  // A bare "yes" takes up what the Echo just offered: the rest of an answer, or the messages.
  const offer = ctx.state.offer;
  if (offer && (name === 'AMAZON.YesIntent' || (freeText && AFFIRMATIVE.test(normalize(freeText))))) {
    return run(ctx, offer === 'read' ? { type: 'read', again: false } : { type: 'continue', text: 'Please continue.' });
  }

  let heard = interpret(name, slots);
  // After "there are 12 more, say read my messages", "continue" and "next" mean the messages.
  if (offer === 'read' && heard.type === 'continue') heard = { type: 'read', again: false };
  if (ctx.state.asked && said) {
    // After Claude asked something, "no" and friends are an answer for Claude, not a goodbye. So are
    // words that name nothing: "read them" after "shall I read them?", "use the cheapest" after "which one?".
    const answers =
      (heard.type === 'stop' && !heard.thanks) || (heard.type === 'read' && heard.vague && offer !== 'read') || (heard.type === 'model' && heard.vague);
    if (answers) heard = { type: 'chat', text: sentenceCase(said) };
  }
  // "Later" and "not now" turn an offer down. What was offered stays where it is.
  if (offer && heard.type === 'skip') return { say: ['Okay.'], keepLastSpeech: true };
  const turn = await run(ctx, heard);
  if (turn.offer || turn.awaiting || turn.end) return turn;
  // A turn that only answered an aside (repeat, help, status, something not understood) leaves the
  // offer standing, unless it said a question from Claude again.
  const aside =
    heard.type === 'repeat' || heard.type === 'help' || heard.type === 'unheard' || heard.type === 'status' || (heard.type === 'model' && !heard.choice);
  // And while the last thing said stays what a repeat would say, it stays true that Claude asked
  // something with it: after an aside, and when Claude could not be reached with the answer.
  return { ...turn, ...(aside && offer && !turn.asked ? { offer } : {}), ...(ctx.state.asked && turn.keepLastSpeech ? { asked: true } : {}) };
}

/**
 * "Alexa, tell Claude Bridge my answer is yes" while a question is still open: the user knows the
 * question (from an announcement, or from an earlier session), so this answers it. With more than
 * one open, or for "skip", the question is asked first.
 */
async function onOneShotAnswer(ctx: Ctx, name: string, freeText: string | null, said: string | null): Promise<Turn | null> {
  const exact = name === 'AnswerIntent' ? said : freeText ? explicitAnswer(freeText) : null;
  const skipping = name === 'SkipIntent' || Boolean(freeText && isSkip(freeText));
  if (!exact && !skipping) return null;
  const open = await openQuestions(ctx);
  const question = open[0];
  if (!question) return null;
  if (!exact || open.length > 1) return askQuestion(question, open.length > 1 ? [`You have ${open.length} questions waiting.`] : []);
  const from = toSpeakable(question.from) || 'Claude';
  await ctx.deps.store.answerQuestion(question.id, sentenceCase(exact));
  return { say: [`Thanks. I'll pass that on to ${from}, as your answer to: ${toSpeakable(question.text)}`, 'Anything else?'] };
}

async function run(ctx: Ctx, heard: Heard): Promise<Turn> {
  const { deps, userKey } = ctx;
  switch (heard.type) {
    case 'unheard':
      return { say: ["Sorry, I didn't catch that."], reprompt: 'You can ask a question, or say stop.', keepLastSpeech: true };
    case 'stop':
      return { say: [heard.thanks ? "You're welcome." : 'Okay.'], end: true };
    case 'help':
      return { say: [deps.brain.available ? HELP : HELP_NO_KEY], keepLastSpeech: true };
    case 'skip':
      // "Later" and "not now" with no question waiting were said to Claude.
      if (heard.text && deps.brain.available) return chat(ctx, heard.text);
      return { say: ['There is nothing to skip right now.'], keepLastSpeech: true };
    case 'read':
      return (await tellWaiting(ctx, heard.again)) ?? { say: ['No new messages.'] };
    case 'note': {
      if (!heard.text) return askForNote(heard.label);
      await deps.store.addNote(heard.text);
      return { say: ['Noted. Your Claudes will see it.'], card: { title: 'Note for Claude', text: heard.text } };
    }
    case 'new':
      await deps.store.resetConversation(userKey);
      return { say: ['Okay, fresh start. What would you like to talk about?'] };
    case 'model': {
      if (!heard.choice) {
        return { say: ["I didn't catch which model. You can say use Opus, use Sonnet, use Haiku or use Fable."], keepLastSpeech: true };
      }
      const id = heard.choice === 'default' ? null : (MODEL_ALIASES[heard.choice] ?? null);
      await deps.store.patchConversation(userKey, { model: id });
      return { say: [`Okay, I'll use ${modelLabel(id ?? resolveModel(deps.env))} from now on.`] };
    }
    case 'repeat': {
      const conv = await deps.store.getConversation(userKey);
      const said = conv.lastSpeech || "I haven't said anything yet.";
      // The hint about waiting messages is repeated as it was said, except on a one-shot request:
      // there it is worked out afresh.
      const hint = WAITING_HINT.exec(said)?.[0] ?? '';
      const last = said.slice(0, said.length - hint.length);
      const after = hint && !ctx.envelope.session?.new ? [hint.trim()] : [];
      // Said again, a question from Claude is open again for as long as Claude still knows it
      // asked, and "yes" answers that. Otherwise the hint, said again, is an offer again.
      const asked = ctx.state.asked || (conv.lastAsked && contextTurns(conv, deps.now()).length > 0);
      const read = asked ? { asked: true } : after.length ? { offer: 'read' as const } : {};
      if (!CONTINUE_INVITE.test(last)) return { say: [last, ...after], keepLastSpeech: true, ...read };
      // Only invite "continue" again while it would still bring the rest.
      const pending = conv.pending;
      const kept = pending && deps.now() - pending.startedAt <= (pending.done ? PENDING_KEEP_MS : PENDING_LOST_MS);
      if (kept) return { say: [last, ...after], keepLastSpeech: true, offer: 'continue' };
      return { say: [last.replace(CONTINUE_INVITE, '') || 'Sorry, I no longer have that answer. Please ask again.', ...after], keepLastSpeech: true, ...read };
    }
    case 'status':
      return status(ctx);
    case 'continue':
      return continueAnswer(ctx, heard.text);
    case 'chat':
      return chat(ctx, heard.text);
  }
}

/** Asks for the words of a note. `label` is kept for a note that named the Claude it is for. */
function askForNote(label = '', say = 'What should the note say?'): Turn {
  return { say: [say], reprompt: 'Go ahead with your note.', awaiting: { kind: 'note', ...(label ? { label } : {}) } };
}

const NOTE_HELP = 'Say what the note should say and I will pass it on, or say stop to leave it.';

/** The user was asked "What should the note say?" and this is what they said next. */
async function onNoteBody(ctx: Ctx, name: string, said: string | null, label: string): Promise<Turn> {
  if (name === 'AMAZON.RepeatIntent') return askForNote(label);
  if (name === 'AMAZON.HelpIntent') return askForNote(label, NOTE_HELP);
  if (!said) {
    if (NOTE_INTENTS.has(name)) return askForNote(NOTE_INTENTS.get(name) || label);
    const heard = interpret(name, ctx.envelope.request.intent?.slots ?? {});
    // Nothing was understood: keep waiting for the note.
    if (heard.type === 'unheard') return askForNote(label, "Sorry, I didn't catch that. What should the note say?");
    if (heard.type === 'skip') return { say: ['Okay, no note taken.'] };
    // A command with no words of its own is carried out. After a plain report the note is still wanted.
    const turn = await run(ctx, heard);
    if (heard.type !== 'status') return turn;
    const { offer: _offer, ...report } = turn;
    return { ...report, ...askForNote(label), say: [...turn.say, 'What should the note say?'] };
  }
  let text = (NOTE_INTENTS.get(name) || label) + sentenceCase(said);
  if (NOTE_INTENTS.has(name)) {
    if (isEmptyNote(said)) return askForNote(NOTE_INTENTS.get(name) || label);
  } else if (isFreeText(name) || name === 'AMAZON.NoIntent') {
    const command = parseCommand(said);
    if (command.type === 'stop' || command.type === 'skip') return { say: ['Okay, no note taken.'] };
    if (command.type === 'repeat') return askForNote(label);
    if (command.type === 'help' || isUnsure(said)) return askForNote(label, NOTE_HELP);
    // "Take a note buy milk" said twice over is still one note, "Buy milk".
    if (command.type === 'note') {
      if (!command.text) return askForNote(command.label ?? label);
      text = command.label ? command.text : label + command.text;
    }
  }
  await ctx.deps.store.addNote(text);
  return { say: ['Noted. Your Claudes will see it.'], card: { title: 'Note for Claude', text } };
}

/** The user is answering a question one of their Claudes asked. */
async function onAnswer(ctx: Ctx, id: string, name: string, said: string | null): Promise<Turn> {
  const { store } = ctx.deps;
  const question = await store.getMessage(id);
  if (!question || question.answeredAt !== undefined) return run(ctx, interpret(name, ctx.envelope.request.intent?.slots ?? {}));
  const from = toSpeakable(question.from) || 'Claude';

  // "My answer is ..." passes the words on exactly, even when they would otherwise be a command.
  const exact = name === 'AnswerIntent' ? said : said && isFreeText(name) ? explicitAnswer(said) : null;
  if (exact) {
    await store.answerQuestion(id, sentenceCase(exact));
    return nextAfterAnswer(ctx, [`Thanks. I'll pass that on to ${from}.`]);
  }

  if (name === 'SkipIntent' || (said && isSkip(said))) {
    await store.markDelivered([id]);
    return nextAfterAnswer(ctx, [`Okay, I'll leave that one.`]);
  }
  if (name === 'AMAZON.RepeatIntent' || (said && parseCommand(said).type === 'repeat')) {
    return { ...askQuestion(question), keepLastSpeech: true };
  }
  if (name === 'AMAZON.HelpIntent' || (said && isFreeText(name) && (parseCommand(said).type === 'help' || isUnsure(said)))) {
    return { say: [`Just say your answer for ${from}, or say skip. ${ANSWER_HELP}`], awaiting: { kind: 'answer', id }, keepLastSpeech: true };
  }
  if (!said) {
    // A command with no words of its own, or nothing recognised: keep the question open.
    return {
      say: ["Sorry, I didn't catch an answer. If you gave one, say it again starting with: my answer is.", `${from} asked: ${toSpeakable(question.text)}`],
      reprompt: `What should I tell ${from}? You can also say skip.`,
      awaiting: { kind: 'answer', id },
    };
  }
  await store.answerQuestion(id, sentenceCase(said));
  return nextAfterAnswer(ctx, [`Thanks. I'll pass that on to ${from}.`]);
}

async function nextAfterAnswer(ctx: Ctx, say: string[]): Promise<Turn> {
  const now = ctx.deps.now();
  const open = (await ctx.deps.store.listMessages({ undeliveredOnly: true }))
    .filter((m) => m.kind === 'question' && now - m.createdAt <= QUESTION_TTL_MS)
    .sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.createdAt - b.createdAt);
  if (open[0]) return askQuestion(open[0], [...say, 'One more.']);
  return { say: [...say, 'Anything else?'] };
}

async function status(ctx: Ctx): Promise<Turn> {
  const { deps, userKey } = ctx;
  const [all, unread, conv] = await Promise.all([
    deps.store.listMessages({ undeliveredOnly: true }),
    deps.store.countUnreadNotes(),
    deps.store.getConversation(userKey),
  ]);
  const waiting = stillWaiting(all, deps.now());
  const model = modelLabel(resolveModel(deps.env, conv.model));
  const name = skillName(deps.env);
  const first = deps.brain.available
    ? `${name} is connected, and I'm using ${model}.`
    : `${name} is connected, but it has no Claude API key yet, so I can only pass along messages and notes.`;
  return {
    say: [first, `${count(waiting.length, 'message')} waiting for you, and ${count(unread, 'note')} your Claudes have not picked up yet.`],
    keepLastSpeech: true,
    // The count was just given.
    noHint: true,
    ...(waiting.length ? { offer: 'read' as const } : {}),
  };
}

/** On a one-shot request ("Alexa, ask Claude Bridge ..."), mention messages that are waiting. */
async function withWaitingHint(ctx: Ctx, turn: Turn): Promise<Turn> {
  const name = ctx.envelope.request.intent?.name;
  if (!ctx.envelope.session?.new || turn.end || turn.awaiting || turn.noHint || name === 'ReadMessagesIntent' || name === 'ReadAgainIntent') return turn;
  const waiting = stillWaiting(await ctx.deps.store.listMessages({ undeliveredOnly: true }), ctx.deps.now());
  if (!waiting.length) return turn;
  const what = waiting.length === 1 ? 'a message' : `${waiting.length} messages`;
  const hinted = { ...turn, say: [...turn.say, `By the way, you have ${what} waiting. Say read my messages.`] };
  // A "yes" after Claude asked something answers Claude, not this hint.
  return turn.offer || turn.asked ? hinted : { ...hinted, offer: 'read' };
}

// ---------------------------------------------------------------------------
// Talking to Claude
// ---------------------------------------------------------------------------

function sentenceCase(text: string): string {
  const t = text.trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

function remaining(ctx: Ctx): number {
  return ctx.deadlineMs - (Date.now() - ctx.startedAt);
}

const HOLDING = ['One moment.', 'Let me think.', 'Give me a second.'];
/** "Close Garage Helper": the skill's own name, whatever it was set to. */
function closesSkill(said: string, title: string): boolean {
  const words = normalize(said).replace(/^(?:please|ok|okay|alexa) /, '').replace(/ (?:please|now)$/, '');
  const name = normalize(title);
  return Boolean(name) && ['exit', 'close', 'quit', 'leave', 'stop', 'end'].some((verb) => words === `${verb} ${name}` || words === `${verb} the ${name}`);
}

const AFFIRMATIVE =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|please|alright|all right|do it|please do|yes do|yes please do|of course|absolutely|definitely|uh huh|mhm+|mm+ ?hm+|m hm+)(?: please)?(?: claude)?$/;

/** Says a short holding phrase through Alexa's progressive response API while Claude works. */
async function sendHolding(ctx: Ctx): Promise<void> {
  const system = ctx.envelope.context?.System;
  const requestId = ctx.envelope.request.requestId;
  if (!system?.apiEndpoint || !system.apiAccessToken || !requestId) return;
  let host: string;
  try {
    const url = new URL(system.apiEndpoint);
    if (url.protocol !== 'https:') return;
    host = url.hostname;
  } catch {
    return;
  }
  if (!/^api(\.[a-z]+)?\.amazonalexa\.com$/.test(host)) return;
  const speech = HOLDING[Math.floor(ctx.startedAt / 1000) % HOLDING.length]!;
  try {
    await ctx.deps.fetch(`https://${host}/v1/directives`, {
      method: 'POST',
      headers: { authorization: `Bearer ${system.apiAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ header: { requestId }, directive: { type: 'VoicePlayer.Speak', speech } }),
    });
  } catch {
    // A missed holding phrase is not worth failing the answer for.
  }
}

async function chat(ctx: Ctx, rawText: string): Promise<Turn> {
  const { deps, userKey } = ctx;
  const text = sentenceCase(rawText);
  if (!text) return { say: ["Sorry, I didn't catch that."], reprompt: 'You can ask a question, or say stop.', keepLastSpeech: true };
  if (!deps.brain.available) {
    return {
      say: ["I can't answer that yet, because this bridge has no Claude API key. I can still read your messages, or take a note for your Claudes."],
      keepLastSpeech: true,
    };
  }

  const conv = await deps.store.getConversation(userKey);
  // A new question replaces what was left of the previous answer.
  if (conv.pending) await deps.store.patchConversation(userKey, { pending: null });
  const history = contextTurns(conv, deps.now()).map((t) => ({ role: t.role, text: t.text }));
  const holdTimer = setTimeout(() => deps.waitUntil(sendHolding(ctx)), ctx.holdAfterMs);
  let reply;
  try {
    reply = await deps.brain.reply({
      history,
      text,
      model: resolveModel(deps.env, conv.model),
      deadlineMs: Math.max(500, remaining(ctx)),
      context: {
        ...(ctx.envelope.request.locale ? { locale: ctx.envelope.request.locale } : {}),
        ...(deps.env.VOICE_INSTRUCTIONS ? { extraInstructions: deps.env.VOICE_INSTRUCTIONS } : {}),
      },
    });
  } finally {
    clearTimeout(holdTimer);
  }

  if (!reply.complete) {
    const spokenRaw = reply.spoken;
    const [, answerTurn] = await deps.store.appendTurns(userKey, [
      { role: 'user', text },
      { role: 'assistant', text: spokenRaw, partial: true },
    ]);
    const turnId = answerTurn!.id;
    await deps.store.patchConversation(userKey, {
      pending: { turnId, startedAt: deps.now(), done: false, remaining: '' },
    });
    deps.waitUntil(
      reply.rest.then(async (outcome) => {
        const full = outcome.fullText;
        const restRaw = full.startsWith(spokenRaw) ? full.slice(spokenRaw.length) : full;
        const rest = takeChunk(toSpeakable(restRaw), PENDING_CHARS).chunk;
        // Nothing was said before the deadline and nothing came after it: say so instead of going quiet.
        const nothing = !outcome.error && !toSpeakable(full) ? CAME_UP_EMPTY : undefined;
        await deps.store.finishPending(userKey, turnId, full, rest, outcome.error?.speak ?? nothing);
        if (outcome.error) await deps.store.recordError('claude', outcome.error.detail);
      }),
    );
    const spoken = toSpeakable(spokenRaw);
    return spoken
      ? { say: [spoken, 'There is more. Say continue to hear the rest.'], card: { title: 'Claude', text: `You: ${text}\n\nClaude: ${spoken} …` }, offer: 'continue' }
      : { say: ["I'm still working on that. Say continue in a moment."], reprompt: 'Say continue to hear the answer.', offer: 'continue' };
  }

  const outcome = await reply.rest;
  if (outcome.error) {
    deps.waitUntil(deps.store.recordError('claude', outcome.error.detail));
    return { say: [outcome.error.speak], keepLastSpeech: true };
  }
  const full = outcome.fullText.trim();
  const speakable = toSpeakable(full);
  // Empty, or nothing a speaker can say (only symbols or emoji).
  if (!speakable) return { say: [CAME_UP_EMPTY], keepLastSpeech: true };

  const { chunk, rest: afterChunk } = takeChunk(speakable, ANSWER_CHUNK);
  const rest = takeChunk(afterChunk, PENDING_CHARS).chunk;
  const [, answerTurn] = await deps.store.appendTurns(userKey, [
    { role: 'user', text },
    { role: 'assistant', text: full },
  ]);
  await deps.store.patchConversation(userKey, {
    pending: rest ? { turnId: answerTurn!.id, startedAt: deps.now(), done: true, remaining: rest } : null,
  });
  const card = { title: 'Claude', text: `You: ${text}\n\nClaude: ${speakable}` };
  if (rest) return { say: [chunk, 'Say continue for more.'], card, offer: 'continue' };
  return { say: [chunk], card, asked: /\?["')\]]*$/.test(chunk) };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** "Continue": speak the rest of an answer that did not fit, waiting briefly if it is still being written. */
async function continueAnswer(ctx: Ctx, originalText: string): Promise<Turn> {
  const { deps, userKey } = ctx;
  let pending = (await deps.store.getConversation(userKey)).pending;
  if (pending?.done && deps.now() - pending.startedAt > PENDING_KEEP_MS) {
    // Too old to be what "continue" refers to.
    await deps.store.patchConversation(userKey, { pending: null });
    pending = undefined;
  }
  if (!pending) {
    if (deps.brain.available) return chat(ctx, originalText || 'Please continue.');
    return { say: ['There is nothing more to read.'], keepLastSpeech: true };
  }
  const lost = (p: PendingAnswer) => !p.done && deps.now() - p.startedAt > PENDING_LOST_MS;
  while (pending && !pending.done && !lost(pending) && remaining(ctx) > 900) {
    await sleep(Math.min(400, Math.max(50, remaining(ctx) - 900)));
    pending = (await deps.store.getConversation(userKey)).pending;
  }
  if (!pending) return { say: ['That was everything.'], keepLastSpeech: true };
  if (lost(pending)) {
    // The background work never reported back (the platform stopped it); do not keep the user waiting.
    await deps.store.patchConversation(userKey, { pending: null });
    return { say: ['Sorry, I lost the rest of that answer. Please ask again.'], keepLastSpeech: true };
  }
  if (!pending.done) {
    return { say: ['Still working on it. Say continue again in a moment.'], reprompt: 'Say continue to hear the answer.', keepLastSpeech: true, offer: 'continue' };
  }

  const { chunk, rest } = takeChunk(pending.remaining, ANSWER_CHUNK);
  await deps.store.patchConversation(userKey, { pending: rest ? { ...pending, remaining: rest } : null });
  if (!chunk) return { say: [pending.error || 'That was everything.'], keepLastSpeech: !pending.error };
  if (rest) return { say: [chunk, 'Say continue for more.'], offer: 'continue' };
  return { say: pending.error ? [chunk, pending.error] : [chunk], asked: /\?["')\]]*$/.test(chunk) };
}

/** One-line summary of what a request was, for the dashboard. */
export function describeHookText(text: string, maxChars = 220): string {
  return firstSentences(toSpeakable(text), maxChars);
}
