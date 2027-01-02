import type { Deps } from '../types';
import { ASKED_FOR_CODE } from '../util';
import { normalize, parseCommand } from './commands';
import { type AlexaEnvelope, type AlexaResponse, renderTurn } from './handler';

/**
 * What a skill hears while the bridge is not paired with any skill.
 *
 * Amazon's signature proves a request came from Alexa, not from the owner's own skill: anyone can
 * create a skill and point it at this address. So a skill is trusted only after someone says the
 * six-digit code that the token-protected dashboard shows. Until then nothing here reads or
 * writes messages, notes or the conversation, and Claude is never called.
 */

const DIGIT_WORDS: Record<string, string> = {
  zero: '0', oh: '0', o: '0', nought: '0',
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15',
  sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
  // What a transcript can make of a digit said on its own.
  won: '1', to: '2', too: '2', tree: '3', for: '4', fore: '4', ate: '8', niner: '9',
};
const TENS: Record<string, string> = {
  twenty: '2', thirty: '3', forty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9',
};
const FILLER = new Set([
  'the', 'my', 'pairing', 'pair', 'code', 'is', "it's", 'its', 'it', 'number', 'and', 'then', 'dash', 'space', 'please',
  // Said before the digits rather than as part of them.
  'ok', 'okay', 'um', 'uh', 'er', 'yes', 'yeah', 'sure', 'alexa',
]);

/**
 * The digits in a spoken code ("4 7 1 9 0 2", "four seven one nine oh two", "forty seven nineteen
 * zero two"), or null when the utterance is anything other than a string of numbers.
 */
export function spokenDigits(raw: string): string | null {
  const tokens = normalize(raw)
    .split(' ')
    .filter((t) => t && !FILLER.has(t));
  if (!tokens.length) return null;
  let digits = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const next = tokens[i + 1];
    if (/^\d+$/.test(token)) digits += token;
    else if ((token === 'double' || token === 'triple') && next !== undefined) {
      const one = /^\d$/.test(next) ? next : DIGIT_WORDS[next];
      if (!one || one.length !== 1) return null;
      digits += one.repeat(token === 'double' ? 2 : 3);
      i += 1;
    } else if (TENS[token]) {
      const unit = next !== undefined ? DIGIT_WORDS[next] : undefined;
      if (unit && unit.length === 1 && unit !== '0') {
        digits += TENS[token] + unit;
        i += 1;
      } else digits += `${TENS[token]}0`;
    } else if (DIGIT_WORDS[token]) digits += DIGIT_WORDS[token];
    else return null;
  }
  return digits;
}

const STOP_INTENTS = new Set(['AMAZON.StopIntent', 'AMAZON.CancelIntent', 'AMAZON.NavigateHomeIntent', 'AMAZON.NoIntent']);
const ASK = 'Open your bridge dashboard, then say the six digit pairing code it shows.';
const REPROMPT = 'Say the six digit pairing code from your bridge dashboard, or say stop.';
const PAUSED = 'Too many wrong codes were tried, so pairing is paused for a while. To go on right away, open your bridge dashboard and select New code.';

/** Everything the user said in this request, whichever slot Alexa put it in. */
function spokenText(envelope: AlexaEnvelope): string {
  const slots = envelope.request.intent?.slots ?? {};
  return Object.values(slots)
    .map((slot) => (slot?.value ?? '').trim())
    .filter(Boolean)
    .join(' ');
}

export async function handlePairing(
  deps: Deps,
  envelope: AlexaEnvelope,
  skillId: string,
  note: (reason: string) => void = () => undefined,
): Promise<AlexaResponse> {
  const request = envelope.request;
  if (request.type !== 'LaunchRequest' && request.type !== 'IntentRequest') return { version: '1.0', response: {} };
  const said = request.type === 'IntentRequest' ? spokenText(envelope) : '';
  if (request.type === 'IntentRequest' && (STOP_INTENTS.has(request.intent?.name ?? '') || (said && parseCommand(said).type === 'stop'))) {
    return renderTurn({ say: ['Okay.'], end: true });
  }

  const digits = said ? spokenDigits(said) : null;
  if (digits === null) {
    const { lockedUntil } = await deps.store.pairingCode();
    if (lockedUntil !== undefined) return renderTurn({ say: [PAUSED], end: true });
    // Shown on the dashboard, so its owner can tell that a skill is reaching the bridge at all.
    deps.waitUntil(deps.store.bump('alexaRequests', { lastAlexaAt: deps.now(), lastAlexaRequest: ASKED_FOR_CODE }));
    return renderTurn({ say: ['This skill is not paired with your Claude bridge yet.', ASK], reprompt: REPROMPT });
  }
  if (digits.length !== 6) {
    if ((await deps.store.pairingCode()).lockedUntil !== undefined) return renderTurn({ say: [PAUSED], end: true });
    return renderTurn({
      say: [`I heard ${digits.length === 1 ? '1 digit' : `${digits.length} digits`}, and the pairing code has six. Say them one at a time.`],
      reprompt: REPROMPT,
    });
  }

  const result = await deps.store.tryPair(skillId, digits);
  if (result === 'locked') {
    note(`Pairing was paused after too many wrong codes (last from Alexa skill ${skillId.slice(0, 80)}). If that was not you, someone else's skill is calling this bridge; nothing was shared with it.`);
    return renderTurn({ say: [PAUSED], end: true });
  }
  if (result === 'wrong') {
    note(`Alexa skill ${skillId.slice(0, 80)} said a wrong pairing code.`);
    return renderTurn({ say: ['That code does not match. Check your bridge dashboard and say the six digits again.'], reprompt: REPROMPT });
  }

  const system = envelope.context?.System;
  const userId = system?.user?.userId ?? envelope.session?.user?.userId;
  deps.waitUntil(
    deps.store.bump('alexaRequests', {
      lastAlexaAt: deps.now(),
      lastAlexaRequest: 'Paired by code',
      ...(request.locale ? { locale: request.locale } : {}),
      ...(system?.apiEndpoint ? { apiEndpoint: system.apiEndpoint } : {}),
      ...(userId ? { ownerUserId: userId } : {}),
    }),
  );
  return renderTurn({
    say: [
      'Paired. This Echo is now connected to your Claude bridge.',
      deps.brain.available
        ? 'Ask me anything, or say read my messages.'
        : 'Say read my messages to hear what your Claudes left for you, or say take a note to leave them something.',
    ],
  });
}
