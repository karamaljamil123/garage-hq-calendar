import { warmCommands } from './alexa/commands';
import { type AlexaEnvelope, handleAlexa } from './alexa/handler';
import { handlePairing } from './alexa/pairing';
import { warmSpeech } from './alexa/speech';
import { verifyAlexaRequest } from './alexa/verify';
import { createBrain } from './claude/brain';
import { handleMcp } from './mcp/server';
import { createNotifier } from './notify';
import type { BridgeStoreApi, Deps, Env } from './types';
import { bearerToken, errorMessage, json, readBodyCapped, safeEqual, skillName, text } from './util';
import { apiHook, apiInbox, apiMessage, apiNewPairingCode, apiSay, apiStatus, apiUnpair } from './web/api';
import { dashboardLists, dashboardPage, htmlFragment, landingPage, voiceModelFile } from './web/pages';
import { buildStatus, TOKEN_RULE, tokenConfigured } from './web/status';

export { BridgeDO } from './store/durable-object';

// Work that is only slow the first time goes here, where the Worker starts: Cloudflare allows a
// second of processor time for start-up, but only 10 ms for a request on the free plan.
try {
  warmCommands();
  warmSpeech();
} catch {
  // Warming up is an optimisation; the same code runs, and reports its own errors, on a request.
}

const MAX_ALEXA_BODY_BYTES = 256 * 1024;

/** Development switches are honoured only when the bridge runs on this machine, never once deployed. */
function isLocal(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function readEnv(env: Env, local: boolean): Env {
  return {
    BRIDGE: env.BRIDGE,
    BRIDGE_STORE: env.BRIDGE_STORE,
    BRIDGE_TOKEN: env.BRIDGE_TOKEN,
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    ALEXA_SKILL_ID: env.ALEXA_SKILL_ID,
    SKILL_NAME: env.SKILL_NAME,
    CLAUDE_MODEL: env.CLAUDE_MODEL,
    CLAUDE_EFFORT: env.CLAUDE_EFFORT,
    WEB_SEARCH: env.WEB_SEARCH,
    VOICE_INSTRUCTIONS: env.VOICE_INSTRUCTIONS,
    VOICEMONKEY_TOKEN: env.VOICEMONKEY_TOKEN,
    VOICEMONKEY_DEVICE: env.VOICEMONKEY_DEVICE,
    ALEXA_CLIENT_ID: env.ALEXA_CLIENT_ID,
    ALEXA_CLIENT_SECRET: env.ALEXA_CLIENT_SECRET,
    ...(local
      ? { ALEXA_VERIFY: env.ALEXA_VERIFY, ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL, ALEXA_CERT_URL_PREFIX: env.ALEXA_CERT_URL_PREFIX }
      : {}),
  };
}

function makeDeps(env: Env, ctx: ExecutionContext): Deps {
  // Called as a plain function so the runtime's fetch keeps its own `this`.
  const doFetch: typeof fetch = (input, init) => fetch(input, init);
  return {
    env,
    store: env.BRIDGE.getByName(env.BRIDGE_STORE?.trim() || 'bridge') as unknown as BridgeStoreApi,
    brain: createBrain(env, { fetch: doFetch }),
    notifier: createNotifier(env, { fetch: doFetch, now: Date.now }),
    waitUntil: (promise) => ctx.waitUntil(promise),
    now: Date.now,
    fetch: doFetch,
  };
}

// ---------------------------------------------------------------------------
// Access control
// ---------------------------------------------------------------------------

const NO_TOKEN = () =>
  json(
    {
      error: 'The bridge has no usable access token yet.',
      fix: `Set a secret named BRIDGE_TOKEN (${TOKEN_RULE}): npx wrangler secret put BRIDGE_TOKEN`,
    },
    503,
  );

/**
 * Checks the bridge token, sent either as "Authorization: Bearer <token>" or as the last path
 * segment (for clients that can only be given a URL). Returns a response when access is refused.
 */
function refuse(env: Env, request: Request, pathToken: string | undefined): Response | null {
  if (!tokenConfigured(env)) return NO_TOKEN();
  const expected = env.BRIDGE_TOKEN!.trim();
  if (pathToken !== undefined) {
    // A wrong address looks like any other missing page.
    return safeEqual(pathToken, expected) ? null : text('Not found', 404);
  }
  const sent = bearerToken(request);
  if (sent && safeEqual(sent, expected)) return null;
  return json({ error: 'Missing or wrong bridge token.' }, 401, { 'www-authenticate': 'Bearer realm="claude-echo-bridge"' });
}

// ---------------------------------------------------------------------------
// Alexa
// ---------------------------------------------------------------------------

let lastRejectionNoted = 0;

/** Records why a request was turned away, at most once a minute so strangers cannot flood storage. */
function noteRejection(deps: Deps, reason: string): void {
  const now = Date.now();
  if (now - lastRejectionNoted < 60_000) return;
  lastRejectionNoted = now;
  deps.waitUntil(deps.store.recordError('alexa-check', reason));
}

async function alexaRoute(deps: Deps, request: Request, startedAt: number): Promise<Response> {
  if (request.method !== 'POST') return text('This address is for Alexa. It only accepts POST.', 405, { allow: 'POST' });
  const body = await readBodyCapped(request, MAX_ALEXA_BODY_BYTES);
  if (body === null) return json({ error: 'Request too large.' }, 413);

  if (deps.env.ALEXA_VERIFY !== 'off') {
    const check = await verifyAlexaRequest({
      body,
      headers: request.headers,
      now: Date.now(),
      fetch: deps.fetch,
      ...(deps.env.ALEXA_CERT_URL_PREFIX ? { certUrlPrefix: deps.env.ALEXA_CERT_URL_PREFIX } : {}),
    });
    if (!check.ok) {
      noteRejection(deps, `Refused a request to /alexa: ${check.reason}.`);
      return json({ error: 'Not a valid Alexa request.', reason: check.reason }, 400);
    }
  }

  let envelope: AlexaEnvelope;
  try {
    envelope = JSON.parse(body) as AlexaEnvelope;
  } catch {
    return json({ error: 'The request body is not JSON.' }, 400);
  }
  if (!envelope || typeof envelope !== 'object' || !envelope.request || typeof envelope.request.type !== 'string') {
    return json({ error: 'Not an Alexa request.' }, 400);
  }

  const skillId = envelope.context?.System?.application?.applicationId ?? envelope.session?.application?.applicationId ?? '';
  if (!skillId) return json({ error: 'The request does not say which skill sent it.' }, 400);
  const meta = await deps.store.getMeta();
  const expected = deps.env.ALEXA_SKILL_ID?.trim() || meta.skillId;
  if (!expected) {
    // Amazon's signature says the request came from Alexa, not whose skill sent it. Until someone
    // says the pairing code from the dashboard, a skill is told how to pair and nothing else.
    return json(await handlePairing(deps, envelope, skillId, (reason) => noteRejection(deps, reason)));
  }
  if (!safeEqual(skillId, expected)) {
    const fix = deps.env.ALEXA_SKILL_ID?.trim()
      ? 'the ALEXA_SKILL_ID setting names a different skill. If the refused one is yours, change ALEXA_SKILL_ID to its ID, or remove the setting and pair by code.'
      : 'this bridge is paired with a different skill. If the refused one is yours, select Forget this skill on the dashboard and pair again.';
    noteRejection(deps, `Refused Alexa skill ${skillId.slice(0, 80)}: ${fix} (Accepted skill: ${expected.slice(0, 80)}.)`);
    return json({ error: 'This bridge is paired with a different Alexa skill.' }, 403);
  }

  return json(await handleAlexa(deps, envelope, meta, { startedAt }));
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/** Names the one script a page may run; a new one for every page. */
const makeNonce = () => crypto.randomUUID().replace(/-/g, '');

async function route(deps: Deps, request: Request, url: URL, startedAt: number): Promise<Response> {
  // Doubled and trailing slashes come from pasting an address that already ended in one.
  const path = url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
  const method = request.method;
  const [, first, second, ...rest] = path.split('/');
  const extra = rest.length > 0;

  if (path === '/') return landingPage(tokenConfigured(deps.env), makeNonce());
  if (path === '/health') return json({ ok: true });
  if (path === '/alexa') return alexaRoute(deps, request, startedAt);

  if (first === 'mcp' && !extra) {
    return refuse(deps.env, request, second) ?? handleMcp(deps, request);
  }

  if (first === 'hook' && !extra) {
    const refused = refuse(deps.env, request, second);
    if (refused) return refused;
    return method === 'POST' ? apiHook(deps, request, url) : text('Send hook events here with POST.', 405, { allow: 'POST' });
  }

  if (first === 'app' && second && !extra) {
    const refused = refuse(deps.env, request, second);
    if (refused) return refused;
    const part = url.searchParams.get('part');
    if (part === 'voice-model') return voiceModelFile(skillName(deps.env));
    const status = await buildStatus(deps, { pairingCode: true });
    if (part === 'live') return htmlFragment(dashboardLists(status));
    return dashboardPage(status, url.origin, second, makeNonce());
  }

  if (first === 'api') {
    const refused = refuse(deps.env, request, undefined);
    if (refused) return refused;
    if (second === 'say' && !extra) return method === 'POST' ? apiSay(deps, request) : text('Use POST.', 405, { allow: 'POST' });
    if (second === 'status' && !extra && method === 'GET') return apiStatus(deps);
    if (second === 'inbox' && !extra && method === 'GET') return apiInbox(deps, url);
    if (second === 'messages' && rest.length === 1 && method === 'GET') return apiMessage(deps, rest[0]!);
    if (second === 'unpair' && !extra && method === 'POST') return apiUnpair(deps);
    if (second === 'pairing-code' && !extra && method === 'POST') return apiNewPairingCode(deps);
  }

  return text('Not found', 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const deps = makeDeps(readEnv(env, isLocal(url.hostname)), ctx);
    try {
      return await route(deps, request, url, startedAt);
    } catch (err) {
      const message = errorMessage(err);
      ctx.waitUntil(deps.store.recordError('bridge', message).catch(() => undefined));
      return json({ error: 'The bridge hit an internal error.', detail: message.slice(0, 300) }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
