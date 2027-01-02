import type {
  BridgeMeta,
  BridgeStoreApi,
  Conversation,
  ConversationPatch,
  ConversationTurn,
  InboxNote,
  NewMessage,
  OutboxMessage,
  PairingState,
} from '../types';

/** Minimal async key-value surface. Matches Durable Object storage and the in-memory test store. */
export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | void>;
}

export const LIMITS = {
  outbox: 60,
  inbox: 60,
  turns: 40,
  messageChars: 1500,
  noteChars: 1500,
  turnChars: 3000,
  fromChars: 40,
} as const;

/** How long a message that goes stale may wait: at least a minute, at most a week. */
const TTL = { min: 60_000, max: 7 * 24 * 60 * 60 * 1000 } as const;

/** Wrong pairing codes allowed per hour before attempts are paused for an hour. */
export const PAIRING = { maxFails: 10, windowMs: 60 * 60 * 1000, lockMs: 60 * 60 * 1000 } as const;

/** Six digits from 1 to 9. No zero: nothing to hear as "oh", and no leading zero for a transcript to drop. */
function newPairCode(): string {
  let code = '';
  while (code.length < 6) {
    for (const byte of crypto.getRandomValues(new Uint8Array(12))) {
      // 252 is the largest multiple of 9 a byte can reach; anything above it would favour some digits.
      if (byte < 252 && code.length < 6) code += String((byte % 9) + 1);
    }
  }
  return code;
}

const KEY = { outbox: 'outbox', inbox: 'inbox', meta: 'meta', latestConv: 'latest-conv' } as const;
const convKey = (userKey: string) => `conv:${userKey}`;

function clip(text: string, max: number): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function emptyConversation(): Conversation {
  return { turns: [], updatedAt: 0, resetAt: 0 };
}

/**
 * All bridge state lives behind this class. It is plain logic over a KV store so the same code
 * runs inside the Durable Object (strongly consistent, single-threaded) and in unit tests.
 */
export class BridgeStore implements BridgeStoreApi {
  constructor(
    private readonly kv: KV,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- ids ---------------------------------------------------------------

  private async nextId(prefix: string): Promise<string> {
    const meta = await this.getMeta();
    meta.seq += 1;
    await this.kv.put(KEY.meta, meta);
    return `${prefix}${meta.seq}`;
  }

  // ---- outbox (Claude -> Echo) ---------------------------------------------

  /** The outbox, minus messages that went stale before anyone heard them. */
  private async outbox(): Promise<OutboxMessage[]> {
    const all = (await this.kv.get<OutboxMessage[]>(KEY.outbox)) ?? [];
    const now = this.now();
    const live = all.filter((m) => !(m.expiresAt !== undefined && m.deliveredAt === undefined && m.expiresAt <= now));
    if (live.length !== all.length) await this.kv.put(KEY.outbox, live);
    return live;
  }

  async addMessage(input: NewMessage): Promise<OutboxMessage> {
    const text = clip(input.text, LIMITS.messageChars);
    if (!text) throw new Error('Message text is empty.');
    const kind = input.kind === 'question' ? 'question' : 'message';
    const message: OutboxMessage = {
      id: await this.nextId(kind === 'question' ? 'q' : 'm'),
      from: clip(input.from || 'Claude', LIMITS.fromChars) || 'Claude',
      text,
      kind,
      urgent: Boolean(input.urgent),
      createdAt: this.now(),
    };
    const ttl = Number(input.ttlMs);
    if (kind === 'message' && Number.isFinite(ttl) && ttl > 0) {
      message.expiresAt = message.createdAt + Math.min(Math.max(ttl, TTL.min), TTL.max);
    }
    const tag = clip(input.tag ?? '', 80);
    let all = await this.outbox();
    if (tag) {
      message.tag = tag;
      all = all.filter((m) => !(m.tag === tag && m.deliveredAt === undefined));
    }
    all.push(message);
    await this.kv.put(KEY.outbox, pruneOutbox(all));
    return message;
  }

  async listMessages(opts: { undeliveredOnly?: boolean; limit?: number } = {}): Promise<OutboxMessage[]> {
    let all = await this.outbox();
    if (opts.undeliveredOnly) all = all.filter((m) => m.deliveredAt === undefined);
    const limit = Math.max(1, Math.min(opts.limit ?? LIMITS.outbox, LIMITS.outbox));
    return all.slice(-limit);
  }

  async getMessage(id: string): Promise<OutboxMessage | null> {
    return (await this.outbox()).find((m) => m.id === id) ?? null;
  }

  async markDelivered(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const wanted = new Set(ids);
    const all = await this.outbox();
    let changed = false;
    for (const m of all) {
      if (wanted.has(m.id) && m.deliveredAt === undefined) {
        m.deliveredAt = this.now();
        changed = true;
      }
    }
    if (changed) await this.kv.put(KEY.outbox, all);
  }

  async cancelMessage(id: string): Promise<boolean> {
    const all = await this.outbox();
    const kept = all.filter((m) => !(m.id === id && m.deliveredAt === undefined));
    if (kept.length === all.length) return false;
    await this.kv.put(KEY.outbox, kept);
    return true;
  }

  async answerQuestion(id: string, answer: string): Promise<OutboxMessage | null> {
    const all = await this.outbox();
    const q = all.find((m) => m.id === id && m.kind === 'question');
    if (!q) return null;
    q.answer = clip(answer, LIMITS.noteChars);
    q.answeredAt = this.now();
    q.deliveredAt ??= this.now();
    await this.kv.put(KEY.outbox, all);
    return q;
  }

  // ---- inbox (Echo -> Claude) ----------------------------------------------

  private async inbox(): Promise<InboxNote[]> {
    return (await this.kv.get<InboxNote[]>(KEY.inbox)) ?? [];
  }

  async addNote(text: string): Promise<InboxNote> {
    const clean = clip(text, LIMITS.noteChars);
    if (!clean) throw new Error('Note text is empty.');
    const note: InboxNote = { id: await this.nextId('n'), text: clean, createdAt: this.now() };
    const all = await this.inbox();
    all.push(note);
    await this.kv.put(KEY.inbox, pruneInbox(all));
    return note;
  }

  async takeNotes(
    opts: { includeRead?: boolean; peek?: boolean; limit?: number; reader?: string; leave?: string[] } = {},
  ): Promise<InboxNote[]> {
    const all = await this.inbox();
    const limit = Math.max(1, Math.min(opts.limit ?? 20, LIMITS.inbox));
    const unread = (n: InboxNote) => n.readAt === undefined;
    // A note addressed to another Claude stays new for that Claude.
    const kept = (n: InboxNote) => unread(n) && (opts.leave?.some((prefix) => n.text.startsWith(prefix)) ?? false);
    // The caller's own new notes first, then the ones it has to leave for another Claude, then, when
    // older ones are asked for, the newest of those: no kind crowds an earlier one out of the list.
    const chosen = new Set<InboxNote>();
    const take = (notes: InboxNote[]) => {
      const room = limit - chosen.size;
      if (room > 0) for (const n of notes.slice(-room)) chosen.add(n);
    };
    take(all.filter((n) => unread(n) && !kept(n)));
    take(all.filter(kept));
    if (opts.includeRead) take(all.filter((n) => !unread(n)));
    const picked = all.filter((n) => chosen.has(n));
    // Copy before mutating so callers see the state as it was when they asked (unread stays visible as unread).
    const result = picked.map((n) => ({ ...n }));
    if (!opts.peek) {
      let changed = false;
      for (const n of picked) {
        if (n.readAt === undefined && !kept(n)) {
          n.readAt = this.now();
          if (opts.reader) n.readBy = clip(opts.reader, LIMITS.fromChars);
          changed = true;
        }
      }
      if (changed) await this.kv.put(KEY.inbox, all);
    }
    return result;
  }

  async countUnreadNotes(): Promise<number> {
    return (await this.inbox()).filter((n) => n.readAt === undefined).length;
  }

  // ---- voice conversation -----------------------------------------------------

  async getConversation(userKey: string): Promise<Conversation> {
    return (await this.kv.get<Conversation>(convKey(userKey))) ?? emptyConversation();
  }

  private async saveConversation(userKey: string, conv: Conversation): Promise<void> {
    conv.updatedAt = this.now();
    if (conv.turns.length > LIMITS.turns) conv.turns = conv.turns.slice(-LIMITS.turns);
    await this.kv.put(convKey(userKey), conv);
    await this.kv.put(KEY.latestConv, userKey);
  }

  async appendTurns(
    userKey: string,
    turns: Array<Pick<ConversationTurn, 'role' | 'text' | 'partial'>>,
  ): Promise<ConversationTurn[]> {
    const conv = await this.getConversation(userKey);
    const added: ConversationTurn[] = [];
    for (const t of turns) {
      const turn: ConversationTurn = {
        id: await this.nextId('t'),
        role: t.role,
        text: clip(t.text, LIMITS.turnChars),
        at: this.now(),
      };
      if (t.partial) turn.partial = true;
      conv.turns.push(turn);
      added.push(turn);
    }
    await this.saveConversation(userKey, conv);
    return added;
  }

  async updateTurn(userKey: string, turnId: string, text: string, partial: boolean): Promise<void> {
    const conv = await this.getConversation(userKey);
    const turn = conv.turns.find((t) => t.id === turnId);
    if (!turn) return;
    turn.text = clip(text, LIMITS.turnChars);
    if (partial) turn.partial = true;
    else delete turn.partial;
    await this.saveConversation(userKey, conv);
  }

  async resetConversation(userKey: string): Promise<void> {
    const conv = await this.getConversation(userKey);
    conv.resetAt = this.now();
    delete conv.pending;
    await this.saveConversation(userKey, conv);
  }

  async patchConversation(userKey: string, patch: ConversationPatch): Promise<void> {
    const conv = await this.getConversation(userKey);
    if (patch.model !== undefined) {
      if (patch.model === null) delete conv.model;
      else conv.model = patch.model;
    }
    if (patch.pending !== undefined) {
      if (patch.pending === null) delete conv.pending;
      else conv.pending = patch.pending;
    }
    if (patch.lastSpeech !== undefined) {
      if (patch.lastSpeech === null) delete conv.lastSpeech;
      else conv.lastSpeech = patch.lastSpeech;
    }
    if (patch.lastAsked !== undefined) {
      if (patch.lastAsked) conv.lastAsked = true;
      else delete conv.lastAsked;
    }
    await this.saveConversation(userKey, conv);
  }

  async finishPending(userKey: string, turnId: string, fullText: string, remaining: string, error?: string): Promise<void> {
    const conv = await this.getConversation(userKey);
    const turn = conv.turns.find((t) => t.id === turnId);
    if (turn) {
      if (fullText.trim()) turn.text = clip(fullText, LIMITS.turnChars);
      delete turn.partial;
    }
    if (conv.pending?.turnId === turnId) {
      conv.pending = { ...conv.pending, done: true, remaining: remaining.trim() };
      if (error) conv.pending.error = clip(error, 300);
    }
    await this.saveConversation(userKey, conv);
  }

  async latestConversation(): Promise<Conversation | null> {
    const userKey = await this.kv.get<string>(KEY.latestConv);
    return userKey ? this.getConversation(userKey) : null;
  }

  // ---- pairing with the Alexa skill ----------------------------------------------

  private pairingOf(meta: BridgeMeta): PairingState {
    const locked = meta.pairLockedUntil !== undefined && meta.pairLockedUntil > this.now();
    return { code: meta.pairCode ?? '', ...(locked ? { lockedUntil: meta.pairLockedUntil } : {}) };
  }

  async pairingCode(): Promise<PairingState> {
    const meta = await this.getMeta();
    if (!meta.pairCode) {
      meta.pairCode = newPairCode();
      await this.kv.put(KEY.meta, meta);
    }
    return this.pairingOf(meta);
  }

  async tryPair(skillId: string, digits: string): Promise<'paired' | 'wrong' | 'locked'> {
    const meta = await this.getMeta();
    const now = this.now();
    if (meta.skillId) return meta.skillId === skillId ? 'paired' : 'wrong';
    if (meta.pairLockedUntil !== undefined && meta.pairLockedUntil > now) return 'locked';
    meta.pairCode ||= newPairCode();
    if (skillId && digits === meta.pairCode) {
      meta.skillId = skillId;
      delete meta.pairCode;
      delete meta.pairFails;
      delete meta.pairFailsSince;
      delete meta.pairLockedUntil;
      // A code of its own that was misheard is no longer a problem. A note about another skill stays.
      if (meta.lastError?.where === 'alexa-check' && meta.lastError.message.includes(skillId)) delete meta.lastError;
      await this.kv.put(KEY.meta, meta);
      return 'paired';
    }
    if (meta.pairFailsSince === undefined || now - meta.pairFailsSince > PAIRING.windowMs) {
      meta.pairFailsSince = now;
      meta.pairFails = 0;
    }
    meta.pairFails = (meta.pairFails ?? 0) + 1;
    let result: 'wrong' | 'locked' = 'wrong';
    if (meta.pairFails >= PAIRING.maxFails) {
      // Guessing gets a fresh code to guess at, after a pause.
      meta.pairLockedUntil = now + PAIRING.lockMs;
      meta.pairCode = newPairCode();
      delete meta.pairFails;
      delete meta.pairFailsSince;
      result = 'locked';
    }
    await this.kv.put(KEY.meta, meta);
    return result;
  }

  async unpair(): Promise<PairingState> {
    const meta = await this.getMeta();
    delete meta.skillId;
    delete meta.ownerUserId;
    delete meta.pairFails;
    delete meta.pairFailsSince;
    delete meta.pairLockedUntil;
    // Pairing starts again, so a wrong code, a pause or a refused skill from before is no longer a problem.
    if (meta.lastError?.where === 'alexa-check' && meta.lastError.message.includes('Alexa skill')) delete meta.lastError;
    meta.pairCode = newPairCode();
    await this.kv.put(KEY.meta, meta);
    return this.pairingOf(meta);
  }

  // ---- meta ---------------------------------------------------------------------

  async getMeta(): Promise<BridgeMeta> {
    return (await this.kv.get<BridgeMeta>(KEY.meta)) ?? { seq: 0, alexaRequests: 0, mcpCalls: 0 };
  }

  async patchMeta(patch: Partial<BridgeMeta>): Promise<BridgeMeta> {
    const meta = await this.getMeta();
    const { seq: _ignored, ...rest } = patch;
    Object.assign(meta, rest);
    await this.kv.put(KEY.meta, meta);
    return meta;
  }

  async bump(counter: 'alexaRequests' | 'mcpCalls', patch: Partial<BridgeMeta> = {}): Promise<void> {
    const meta = await this.getMeta();
    const { seq: _ignored, ...rest } = patch;
    Object.assign(meta, rest);
    meta[counter] = (meta[counter] ?? 0) + 1;
    await this.kv.put(KEY.meta, meta);
  }

  async recordError(where: string, message: string): Promise<void> {
    await this.patchMeta({ lastError: { at: this.now(), where, message: clip(message, 500) } });
  }
}

/** Keep everything not yet spoken; drop the oldest spoken messages beyond the cap. */
function pruneOutbox(all: OutboxMessage[]): OutboxMessage[] {
  let excess = all.length - LIMITS.outbox;
  if (excess <= 0) return all;
  const kept = all.filter((m) => {
    if (excess > 0 && m.deliveredAt !== undefined) {
      excess -= 1;
      return false;
    }
    return true;
  });
  return kept.slice(-LIMITS.outbox);
}

function pruneInbox(all: InboxNote[]): InboxNote[] {
  let excess = all.length - LIMITS.inbox;
  if (excess <= 0) return all;
  const kept = all.filter((n) => {
    if (excess > 0 && n.readAt !== undefined) {
      excess -= 1;
      return false;
    }
    return true;
  });
  return kept.slice(-LIMITS.inbox);
}

/** Turns that should be sent to Claude: after the last reset, no long silent gaps, newest last. */
export function contextTurns(
  conv: Conversation,
  now: number,
  opts: { maxTurns?: number; idleMs?: number } = {},
): ConversationTurn[] {
  const maxTurns = opts.maxTurns ?? 24;
  const idleMs = opts.idleMs ?? 4 * 60 * 60 * 1000;
  const eligible = conv.turns.filter((t) => t.at > conv.resetAt && t.text);
  const out: ConversationTurn[] = [];
  let newer = now;
  for (let i = eligible.length - 1; i >= 0 && out.length < maxTurns; i -= 1) {
    const turn = eligible[i]!;
    if (newer - turn.at > idleMs) break;
    out.unshift(turn);
    newer = turn.at;
  }
  // The API needs the history to open with a user turn.
  while (out.length && out[0]!.role !== 'user') out.shift();
  return out;
}
