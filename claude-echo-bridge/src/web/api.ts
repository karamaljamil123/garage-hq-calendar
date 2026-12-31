import { firstSentences, toSpeakable } from '../alexa/speech';
import { sayOnEcho } from '../bridge';
import type { Deps } from '../types';
import { json } from '../util';
import { buildStatus } from './status';

/** Plain HTTP endpoints for scripts, automations and Claude Code hooks. All sit behind the bridge token. */

const MAX_BODY_CHARS = 64 * 1024;

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const raw = await request.text();
  if (!raw.trim() || raw.length > MAX_BODY_CHARS) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** POST /api/say  {"text": "...", "from": "My script", "urgent": false, "question": false, "replace_key": "..."} */
export async function apiSay(deps: Deps, request: Request): Promise<Response> {
  const body = await readJson(request);
  const text = str(body?.text);
  if (!body || !text) return json({ ok: false, error: 'Send JSON with a "text" field, for example {"text": "The backup finished."}' }, 400);
  const key = str(body.replace_key);
  const result = await sayOnEcho(deps, {
    text,
    from: str(body.from) || 'Bridge API',
    urgent: body.urgent === true,
    kind: body.question === true || body.kind === 'question' ? 'question' : 'message',
    ...(key ? { tag: `key:${key}` } : {}),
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

/** POST /api/unpair  forget the paired Alexa skill, so the next skill to call is paired instead */
export async function apiUnpair(deps: Deps): Promise<Response> {
  await deps.store.patchMeta({ skillId: '', ownerUserId: '' });
  return json({ ok: true, note: deps.env.ALEXA_SKILL_ID ? 'ALEXA_SKILL_ID is set, so that skill stays the only one accepted.' : 'Unpaired.' });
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

/** Turns a Claude Code hook event into something worth saying, or null when it should stay quiet. */
export function describeHookEvent(event: Record<string, unknown>): HookMessage | null {
  const name = str(event.hook_event_name);
  const project = projectName(str(event.cwd));
  const where = project ? ` in ${project}` : '';
  if (name === 'Notification') {
    const kind = str(event.notification_type);
    if (kind === 'auth_success') return null;
    const detail = firstSentences(toSpeakable(str(event.message)), 200);
    if (kind === 'idle_prompt') return { text: `Claude Code is waiting for you${where}.`, urgent: false };
    if (kind === 'permission_prompt') {
      return { text: `Claude Code needs your approval${where}.${detail ? ` ${detail}` : ''}`, urgent: true };
    }
    return { text: `Claude Code needs you${where}.${detail ? ` ${detail}` : ''}`, urgent: false };
  }
  if (name === 'Stop' || name === 'SubagentStop') {
    const summary = firstSentences(toSpeakable(str(event.last_assistant_message)), 220);
    const who = name === 'Stop' ? 'Claude Code' : 'A Claude Code helper';
    return { text: `${who} finished${where}.${summary ? ` ${summary}` : ''}`, urgent: false };
  }
  return null;
}

/**
 * POST /hook  (or /hook/<token>)  receives Claude Code hook events and queues a spoken notice.
 * Optional query: ?events=notification,stop  (default) and ?from=Claude%20Code.
 * Always answers 200 with {} so a hook can never block or change what Claude Code does.
 */
export async function apiHook(deps: Deps, request: Request, url: URL): Promise<Response> {
  const event = await readJson(request);
  const name = str(event?.hook_event_name);
  const wanted = (url.searchParams.get('events') ?? 'notification,stop')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const message = event && wanted.includes(name.toLowerCase()) ? describeHookEvent(event) : null;
  if (event && message) {
    // One waiting notice per event type and session: a newer one replaces an unheard older one.
    const session = str(event.session_id).slice(0, 24) || projectName(str(event.cwd)) || 'session';
    await sayOnEcho(deps, {
      text: message.text,
      from: url.searchParams.get('from')?.trim() || 'Claude Code',
      urgent: message.urgent,
      tag: `hook:${name}:${session}`,
    });
  }
  return json({});
}
