import { firstSentences, toSpeakable } from '../alexa/speech';
import { sayOnEcho } from '../bridge';
import type { Deps } from '../types';
import { errorMessage, json, readBodyCapped } from '../util';
import { buildStatus } from './status';

/** Plain HTTP endpoints for scripts, automations and Claude Code hooks. All sit behind the bridge token. */

const MAX_BODY_BYTES = 64 * 1024;

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await readBodyCapped(request, MAX_BODY_BYTES);
  if (!raw?.trim()) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Minutes (from JSON or a query string) as milliseconds; undefined when absent or not a positive number. */
function minutes(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n * 60_000 : undefined;
}

/** POST /api/say  {"text": "...", "from": "My script", "urgent": false, "question": false, "replace_key": "...", "expires_in_minutes": 90} */
export async function apiSay(deps: Deps, request: Request): Promise<Response> {
  const body = await readJson(request);
  const text = str(body?.text);
  if (!body || !text) return json({ ok: false, error: 'Send JSON with a "text" field, for example {"text": "The backup finished."}' }, 400);
  const key = str(body.replace_key);
  const ttlMs = minutes(body.expires_in_minutes);
  const result = await sayOnEcho(deps, {
    text,
    from: str(body.from) || 'Bridge API',
    urgent: body.urgent === true,
    kind: body.question === true || body.kind === 'question' ? 'question' : 'message',
    ...(key ? { tag: `key:${key}` } : {}),
    ...(ttlMs ? { ttlMs } : {}),
  });
  return json({ ok: true, id: result.message.id, kind: result.message.kind, delivery: result.delivery, push: result.notifications });
}

/** GET /api/status */
export async function apiStatus(deps: Deps): Promise<Response> {
  return json(await buildStatus(deps));
}

/** GET /api/inbox            look at voice notes without collecting them
 *  GET /api/inbox?collect=1  return the new ones and mark them collected */
export async function apiInbox(deps: Deps, url: URL): Promise<Response> {
  const collect = url.searchParams.get('collect') === '1';
  const notes = await deps.store.takeNotes({
    peek: !collect,
    includeRead: url.searchParams.get('all') === '1',
    limit: 50,
    reader: url.searchParams.get('from')?.trim() || 'Bridge API',
  });
  return json({ notes });
}

/** GET /api/messages/<id>  a queued message or question, including a spoken answer */
export async function apiMessage(deps: Deps, id: string): Promise<Response> {
  const message = await deps.store.getMessage(id);
  return message ? json({ message }) : json({ error: 'No such message.' }, 404);
}

/** POST /api/unpair  forget the paired Alexa skill; a skill then has to say a new pairing code */
export async function apiUnpair(deps: Deps): Promise<Response> {
  await deps.store.unpair();
  return json({
    ok: true,
    note: deps.env.ALEXA_SKILL_ID?.trim()
      ? 'ALEXA_SKILL_ID is set, so that skill stays the only one accepted.'
      : 'Unpaired. The dashboard shows the new pairing code to say to the Echo.',
  });
}

/** POST /api/pairing-code  issue a fresh pairing code and lift a pause after wrong codes (only while no skill is paired) */
export async function apiNewPairingCode(deps: Deps): Promise<Response> {
  if (deps.env.ALEXA_SKILL_ID?.trim()) return json({ ok: false, error: 'ALEXA_SKILL_ID is set, so no pairing code is used.' }, 409);
  if ((await deps.store.getMeta()).skillId) return json({ ok: false, error: 'A skill is already paired. Forget it first.' }, 409);
  await deps.store.unpair();
  return json({ ok: true, note: 'The dashboard shows the new pairing code.' });
}

// ---------------------------------------------------------------------------
// Claude Code hooks
// ---------------------------------------------------------------------------

function projectName(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return toSpeakable((parts[parts.length - 1] ?? '').replace(/[-_.]+/g, ' ')).slice(0, 60);
}

interface HookMessage {
  text: string;
  urgent: boolean;
}

/** Notification types that mean Claude Code cannot go on without the person. */
const NEEDS_YOU = new Set(['elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input', 'quota_auto_resume_stale', 'quota_auto_resume_disabled']);

/** Turns a Claude Code hook event into something worth saying, or null when it should stay quiet. */
export function describeHookEvent(event: Record<string, unknown>): HookMessage | null {
  const name = str(event.hook_event_name);
  const project = projectName(str(event.cwd));
  const where = project ? ` in ${project}` : '';
  if (name === 'Notification') {
    const kind = str(event.notification_type);
    const detail = firstSentences(toSpeakable(str(event.message)), 200);
    const more = detail ? ` ${detail}` : '';
    if (kind === 'idle_prompt') return { text: `Claude Code is waiting for you${where}.`, urgent: false };
    if (kind === 'permission_prompt') return { text: `Claude Code needs your approval${where}.${more}`, urgent: true };
    if (kind === 'agent_completed') return { text: `A Claude Code background session ended${where}.${more}`, urgent: false };
    // Older versions of Claude Code send no type; their notifications all meant "come back".
    if (!kind || NEEDS_YOU.has(kind)) return { text: `Claude Code needs you${where}.${more}`, urgent: false };
    // Sign-in results, answered forms, tasks that resumed by themselves, and types added later.
    return null;
  }
  if (name === 'Stop' || name === 'SubagentStop') {
    const summary = firstSentences(toSpeakable(str(event.last_assistant_message)), 220);
    const who = name === 'Stop' ? 'Claude Code' : 'A Claude Code helper';
    // Claude Code lists what is still going on in the session when it stops (for a helper, the lists
    // describe the session that started it): work in the background, and check-ins it scheduled.
    let more = '';
    if (name === 'Stop' && some(event.background_tasks)) more = ', with background work still running';
    else if (name === 'Stop' && some(event.session_crons)) more = ' for now, and has a check scheduled';
    return { text: `${who} finished${where}${more}.${summary ? ` ${summary}` : ''}`, urgent: false };
  }
  return null;
}

const some = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

/** A "finished" or "needs you" notice is old news by the next day. */
const HOOK_NOTICE_MINUTES = 12 * 60;

/** "Waiting for you" adds nothing this soon after another notice from the same session. */
const IDLE_QUIET_MS = 5 * 60_000;

/**
 * POST /hook  (or /hook/<token>)  receives Claude Code hook events and queues a spoken notice.
 * Which events are announced comes from the X-Bridge-Events header or ?events= (default
 * "notification,stop"; separate with commas or spaces). Optional query: ?from=Claude%20Code and
 * ?expires_in_minutes=720 (default; how long an unheard notice is kept).
 * Always answers 200 with {} so a hook can never block or change what Claude Code does.
 */
export async function apiHook(deps: Deps, request: Request, url: URL): Promise<Response> {
  const event = await readJson(request);
  const name = str(event?.hook_event_name);
  const wanted = (request.headers.get('x-bridge-events')?.trim() || url.searchParams.get('events')?.trim() || 'notification,stop')
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  const message = event && wanted.includes(name.toLowerCase()) ? describeHookEvent(event) : null;
  if (!event || !message) return json({});
  try {
    // One waiting notice per session: the newest state replaces an unheard older one, so
    // "needs your approval" is not read out after that session has already finished.
    const session = str(event.session_id).slice(0, 24) || projectName(str(event.cwd)) || 'session';
    const tag = name === 'SubagentStop' ? `hook:${session}:helper` : `hook:${session}`;
    if (str(event.notification_type) === 'idle_prompt') {
      // Claude Code sends this about a minute after every turn it finishes while you are away.
      // It must not replace the "finished" notice and its summary, or be said right after it.
      const now = deps.now();
      const recent = (await deps.store.listMessages()).some((m) => m.tag === tag && (m.deliveredAt === undefined || now - m.createdAt < IDLE_QUIET_MS));
      if (recent) return json({});
    }
    await sayOnEcho(
      deps,
      {
        text: message.text,
        from: url.searchParams.get('from')?.trim() || 'Claude Code',
        urgent: message.urgent,
        tag,
        ttlMs: minutes(url.searchParams.get('expires_in_minutes')) ?? HOOK_NOTICE_MINUTES * 60_000,
      },
      // The hook gets its answer straight away; a slow push add-on must not hold Claude Code up.
      { pushInBackground: true },
    );
  } catch (err) {
    deps.waitUntil(deps.store.recordError('hook', errorMessage(err)));
  }
  return json({});
}
