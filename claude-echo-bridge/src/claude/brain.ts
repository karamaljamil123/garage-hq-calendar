import Anthropic from '@anthropic-ai/sdk';
import { completeSentences } from '../alexa/speech';
import type { Env, VoiceBrain, VoiceOutcome, VoiceReply, VoiceReplyRequest } from '../types';
import { errorMessage } from '../util';
import { modelInfo, resolveEffort } from './models';

type StreamParams = Parameters<Anthropic['beta']['messages']['stream']>[0];

/** Alexa keeps a request alive for 8 s and a Worker may run ~30 s past its response; stop well inside that. */
const HARD_LIMIT_MS = 26_000;
/**
 * Room for the model's thinking as well as the answer: thinking counts toward this limit, and a
 * limit sized for the spoken words alone can be used up before any of them are written.
 */
const MAX_TOKENS = 6000;
/** A web search can pause a turn; resume it at most this many times. */
const MAX_RESUMES = 3;

const VOICE_PROMPT = `You are Claude, talking with someone through their Amazon Echo smart speaker. Everything you write is turned into speech and played aloud, and what they say reaches you as a speech-to-text transcript.

How to answer here:
- Talk the way a knowledgeable friend would. Lead with the answer. Most replies should be one to three sentences. Go longer only when they ask for depth, a story or step-by-step help, and even then stay under about 150 words unless they ask for more.
- Use plain spoken sentences only. No markdown, lists, headings, emoji, code or web addresses, because the speaker would read the symbols out loud. Write numbers, units and dates the way people say them.
- The transcript has no punctuation and mishears words; your own name often arrives as "cloud" or "clawed". Work out what they most plausibly meant, and ask a short clarifying question only when you really cannot tell.
- From here you cannot see a screen, set timers, play music or control devices. If they want one of those, say so briefly and suggest asking Alexa directly.
- This speaker is also a bridge to their other Claude sessions, such as Claude Code, Cowork and the Claude apps. You cannot pass anything on yourself: the bridge does that when they begin a turn with certain words, and anything else they say comes to you. If they want to leave something for those sessions, tell them to say "take a note" followed by the message, or "tell Claude Code" or "tell Cowork" followed by the message when it is for one of them. If they ask about messages from those sessions, tell them to say "read my messages". They can also say "continue" to hear the rest of a long answer, "repeat" to hear the last thing again, "read my messages again" for the last messages, "new conversation" to start fresh, "use haiku", "use sonnet", "use opus" or "use fable" to change which model answers and "use the default" to change it back, "status", "help", and "stop" when they are done. When one of those sessions has asked them something, the bridge asks it aloud and passes on what they say next: "skip" leaves it unanswered and it is not asked again, "stop" keeps it for the next time they open the skill, and "my answer is" followed by the words passes on an answer that is itself one of these words. Mention these only when they are what the person is after.`;

export function buildSystemPrompt(req: VoiceReplyRequest, now: number): string {
  const parts = [VOICE_PROMPT];
  const facts = [`Today's date is ${new Date(now).toISOString().slice(0, 10)} (UTC); you do not know their local time.`];
  if (req.context?.locale) facts.push(`Their Alexa language setting is ${req.context.locale}.`);
  parts.push(facts.join(' '));
  const extra = req.context?.extraInstructions?.trim();
  if (extra) parts.push(`About the person you are talking with, in their own words:\n${extra}`);
  return parts.join('\n\n');
}

function speakableError(err: unknown): { speak: string; detail: string } {
  const detail = err instanceof Anthropic.APIError ? `${err.status ?? 'no status'} ${err.message}` : errorMessage(err);
  let speak = 'Something went wrong while talking to Claude. Please try again.';
  if (err instanceof Anthropic.AuthenticationError) {
    speak = "The bridge's Claude API key was rejected. Check the key in your Cloudflare settings.";
  } else if (err instanceof Anthropic.PermissionDeniedError) {
    speak = "The bridge's Claude API key is not allowed to use that model.";
  } else if (err instanceof Anthropic.NotFoundError) {
    speak = 'The Claude model this bridge is set to use was not found.';
  } else if (err instanceof Anthropic.RateLimitError) {
    speak = 'Claude is rate limited right now. Try again in a minute.';
  } else if (err instanceof Anthropic.BadRequestError) {
    speak = 'Claude rejected that request. The bridge dashboard shows the reason.';
  } else if (err instanceof Anthropic.APIConnectionTimeoutError || err instanceof Anthropic.APIUserAbortError) {
    speak = 'Claude took too long to answer. Please try again.';
  } else if (err instanceof Anthropic.APIConnectionError) {
    speak = "I couldn't reach Claude just now. Please try again.";
  } else if (err instanceof Anthropic.InternalServerError) {
    speak = 'Claude is having trouble right now. Try again shortly.';
  }
  return { speak, detail: detail.slice(0, 400) };
}

class ClaudeBrain implements VoiceBrain {
  readonly available = true;

  constructor(
    private readonly env: Env,
    private readonly client: Anthropic,
    private readonly now: () => number,
  ) {}

  async reply(req: VoiceReplyRequest): Promise<VoiceReply> {
    let text = '';
    const run = this.generate(req, (delta) => {
      text += delta;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), Math.max(0, req.deadlineMs));
    });
    const first = await Promise.race([run, deadline]);
    clearTimeout(timer);
    if (first !== 'deadline') return { spoken: first.fullText, complete: true, rest: Promise.resolve(first) };
    // Out of time: hand back the sentences that are finished and keep generating in the background.
    return { spoken: completeSentences(text).done, complete: false, rest: run };
  }

  /** Runs the whole exchange. Never rejects. */
  private async generate(req: VoiceReplyRequest, onText: (delta: string) => void): Promise<VoiceOutcome> {
    let fullText = '';
    const collect = (delta: string) => {
      fullText += delta;
      onText(delta);
    };
    const info = modelInfo(req.model);
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      ...req.history.filter((t) => t.text.trim()).map((t) => ({ role: t.role, content: t.text })),
      { role: 'user' as const, content: req.text },
    ];
    const params: StreamParams = {
      model: req.model,
      max_tokens: MAX_TOKENS,
      system: buildSystemPrompt(req, this.now()),
      messages,
      // Thinking is left to the model's default; effort is what keeps a spoken reply quick.
      ...(info?.effort ? { output_config: { effort: resolveEffort(this.env) } } : {}),
      // If the model declines for policy reasons, let the API retry on its default substitute.
      ...(info?.fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      ...(this.env.WEB_SEARCH?.trim().toLowerCase() === 'on'
        ? { tools: [{ type: 'web_search_20260318' as const, name: 'web_search' as const, max_uses: 2 }] }
        : {}),
    };

    const started = Date.now();
    try {
      for (let round = 0; round <= MAX_RESUMES; round += 1) {
        const stream = this.client.beta.messages.stream(params);
        stream.on('text', collect);
        const budget = HARD_LIMIT_MS - (Date.now() - started);
        const guard = setTimeout(() => stream.abort(), Math.max(0, budget));
        let message: Anthropic.Beta.BetaMessage;
        try {
          message = await stream.finalMessage();
        } finally {
          clearTimeout(guard);
        }

        if (message.stop_reason === 'refusal') {
          const details = message.stop_details;
          const category = (details?.type === 'refusal' && details.category) || 'unspecified';
          return {
            fullText,
            refused: true,
            error: { speak: "Sorry, I can't help with that one.", detail: `Claude declined the request (category: ${category}).` },
          };
        }
        if (message.stop_reason === 'pause_turn') {
          // A server tool is still running: send the turn back unchanged to let it finish.
          params.messages = [...params.messages, { role: 'assistant', content: message.content as Anthropic.Beta.BetaContentBlockParam[] }];
          // The search tool may have started a container; later requests have to name it.
          if (message.container?.id) params.container = message.container.id;
          continue;
        }
        if (message.stop_reason === 'max_tokens') {
          // Cut off mid-sentence: keep the sentences that are whole.
          const kept = completeSentences(fullText).done || fullText;
          if (kept.trim()) return { fullText: kept };
          return {
            fullText: '',
            error: {
              speak: 'Sorry, that one took more thinking than I have room for. Try asking it more simply.',
              detail: `Claude used all ${MAX_TOKENS} output tokens before writing any of the answer.`,
            },
          };
        }
        return { fullText };
      }
      return { fullText };
    } catch (err) {
      return { fullText, error: speakableError(err) };
    }
  }
}

const NO_KEY: VoiceBrain = {
  available: false,
  async reply() {
    const outcome: VoiceOutcome = {
      fullText: '',
      error: { speak: 'This bridge has no Claude API key yet.', detail: 'ANTHROPIC_API_KEY is not set.' },
    };
    return { spoken: '', complete: true, rest: Promise.resolve(outcome) };
  },
};

export function createBrain(env: Env, deps: { fetch?: typeof fetch; now?: () => number } = {}): VoiceBrain {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return NO_KEY;
  // Everything is passed explicitly so nothing is picked up from ambient process variables.
  const client = new Anthropic({
    apiKey,
    authToken: null,
    baseURL: env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com',
    maxRetries: 1,
    timeout: 25_000,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  return new ClaudeBrain(env, client, deps.now ?? Date.now);
}
