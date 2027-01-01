import { describe, expect, it } from 'vitest';
import { BridgeStore, contextTurns, LIMITS } from '../src/store/bridge-store';
import { MemoryKV } from '../src/store/memory';
import { serialized } from '../src/store/serialized';

function makeStore() {
  let clock = 1_000_000;
  const store = serialized(new BridgeStore(new MemoryKV(), () => clock));
  return { store, tick: (ms: number) => (clock += ms), now: () => clock };
}

/** Creation time of the newest message (the fake clock's current value when it was added). */
const store_now = (all: Array<{ createdAt: number }>) => all[all.length - 1]!.createdAt;

describe('bridge store', () => {
  it('queues messages with ids, defaults and length limits', async () => {
    const { store } = makeStore();
    const m = await store.addMessage({ text: '  Hello   there \n friend ' });
    const q = await store.addMessage({ text: 'Ship it?', kind: 'question', from: 'Claude Code', urgent: true });
    expect(m).toMatchObject({ id: 'm1', from: 'Claude', text: 'Hello there friend', kind: 'message', urgent: false });
    expect(q).toMatchObject({ id: 'q2', from: 'Claude Code', kind: 'question', urgent: true });
    const long = await store.addMessage({ text: 'x'.repeat(5000), from: 'y'.repeat(100) });
    expect(long.text).toHaveLength(LIMITS.messageChars);
    expect(long.text.endsWith('…')).toBe(true);
    expect(long.from).toHaveLength(LIMITS.fromChars);
    await expect(store.addMessage({ text: '   ' })).rejects.toThrow(/empty/);
  });

  it('marks delivery, cancels only what is still waiting, and records answers', async () => {
    const { store } = makeStore();
    const a = await store.addMessage({ text: 'A' });
    const b = await store.addMessage({ text: 'B' });
    const q = await store.addMessage({ text: 'Q?', kind: 'question' });
    await store.markDelivered([a.id, 'nope']);
    expect((await store.listMessages({ undeliveredOnly: true })).map((m) => m.id)).toEqual([b.id, q.id]);
    expect(await store.cancelMessage(a.id)).toBe(false);
    expect(await store.cancelMessage(b.id)).toBe(true);
    expect(await store.getMessage(b.id)).toBeNull();
    expect(await store.answerQuestion(a.id, 'x')).toBeNull();
    const answered = await store.answerQuestion(q.id, 'yes please');
    expect(answered).toMatchObject({ answer: 'yes please' });
    expect(answered?.deliveredAt).toBeDefined();
    expect(await store.listMessages({ undeliveredOnly: true })).toEqual([]);
  });

  it('replaces a waiting message that has the same tag, but not one already read out', async () => {
    const { store } = makeStore();
    const first = await store.addMessage({ text: 'Step 1 of 3', tag: 'progress' });
    const second = await store.addMessage({ text: 'Step 2 of 3', tag: 'progress' });
    expect((await store.listMessages()).map((m) => m.id)).toEqual([second.id]);
    expect(first.id).not.toBe(second.id);
    await store.markDelivered([second.id]);
    await store.addMessage({ text: 'Step 3 of 3', tag: 'progress' });
    expect((await store.listMessages()).map((m) => m.text)).toEqual(['Step 2 of 3', 'Step 3 of 3']);
  });

  it('drops news that went stale before anyone heard it, but never a question or something already heard', async () => {
    const { store, tick } = makeStore();
    const stale = await store.addMessage({ text: 'The build is running.', ttlMs: 30 * 60_000 });
    const heard = await store.addMessage({ text: 'Heard in time.', ttlMs: 30 * 60_000 });
    const keeps = await store.addMessage({ text: 'No expiry.' });
    const question = await store.addMessage({ text: 'Still want this?', kind: 'question', ttlMs: 30 * 60_000 });
    expect(stale.expiresAt).toBe(stale.createdAt + 30 * 60_000);
    expect(question.expiresAt).toBeUndefined();
    await store.markDelivered([heard.id]);
    tick(29 * 60_000);
    expect(await store.listMessages({ undeliveredOnly: true })).toHaveLength(3);
    tick(2 * 60_000);
    expect((await store.listMessages()).map((m) => m.id)).toEqual([heard.id, keeps.id, question.id]);
    expect(await store.getMessage(stale.id)).toBeNull();
    expect(await store.cancelMessage(stale.id)).toBe(false);
    // Limits: at least a minute, at most a week; nonsense is ignored.
    expect((await store.addMessage({ text: 'a', ttlMs: 5 })).expiresAt).toBe(store_now(await store.listMessages()) + 60_000);
    expect((await store.addMessage({ text: 'b', ttlMs: Number.NaN })).expiresAt).toBeUndefined();
    expect((await store.addMessage({ text: 'c', ttlMs: -1 })).expiresAt).toBeUndefined();
    const week = await store.addMessage({ text: 'd', ttlMs: 1e15 });
    expect(week.expiresAt).toBe(week.createdAt + 7 * 24 * 60 * 60 * 1000);
  });

  it('never drops something that has not been heard yet when trimming', async () => {
    const { store } = makeStore();
    const keep = await store.addMessage({ text: 'unheard and old' });
    for (let i = 0; i < LIMITS.outbox + 20; i += 1) {
      const m = await store.addMessage({ text: `filler ${i}` });
      await store.markDelivered([m.id]);
    }
    const all = await store.listMessages();
    expect(all).toHaveLength(LIMITS.outbox);
    expect(all.some((m) => m.id === keep.id)).toBe(true);
  });

  it('hands each voice note to one reader unless asked to peek', async () => {
    const { store, tick } = makeStore();
    await store.addNote('first note');
    tick(1000);
    await store.addNote('second note');
    expect(await store.countUnreadNotes()).toBe(2);
    expect((await store.takeNotes({ peek: true })).map((n) => n.text)).toEqual(['first note', 'second note']);
    expect(await store.countUnreadNotes()).toBe(2);
    const taken = await store.takeNotes({ reader: 'Claude Code' });
    expect(taken.every((n) => n.readAt === undefined)).toBe(true);
    expect(await store.takeNotes()).toEqual([]);
    const all = await store.takeNotes({ includeRead: true });
    expect(all.map((n) => n.readBy)).toEqual(['Claude Code', 'Claude Code']);
    await expect(store.addNote('  ')).rejects.toThrow(/empty/);
  });

  it('leaves notes with a given beginning uncollected', async () => {
    const { store } = makeStore();
    await store.addNote('For Cowork: draft the summary');
    await store.addNote('buy milk');
    const seen = await store.takeNotes({ reader: 'Claude Code', leave: ['For Cowork: '] });
    expect(seen.map((n) => n.text)).toEqual(['For Cowork: draft the summary', 'buy milk']);
    expect(await store.countUnreadNotes()).toBe(1);
    expect((await store.takeNotes({ reader: 'Cowork', leave: ['For Claude Code: '] })).map((n) => n.text)).toEqual(['For Cowork: draft the summary']);
    expect((await store.takeNotes({ includeRead: true })).map((n) => n.readBy)).toEqual(['Cowork', 'Claude Code']);
    expect(await store.countUnreadNotes()).toBe(0);
  });

  it('shows new notes before collected ones when older notes are asked for too', async () => {
    const { store } = makeStore();
    for (let i = 1; i <= 22; i += 1) await store.addNote(`thing number ${i}`);
    await store.takeNotes({ reader: 'Claude', limit: 60 });
    await store.addNote('For Cowork: draft the email');
    await store.addNote('For Claude Code: rerun the tests');
    const leave = ['For Claude Code: ', 'For Cowork: '];
    const all = await store.takeNotes({ includeRead: true, peek: true, reader: 'Claude', leave, limit: 20 });
    expect(all.map((n) => n.text)).toEqual([...Array.from({ length: 18 }, (_, i) => `thing number ${i + 5}`), 'For Cowork: draft the email', 'For Claude Code: rerun the tests']);
    const forCode = await store.takeNotes({ includeRead: true, peek: true, reader: 'Claude Code', leave: ['For Cowork: '], limit: 20 });
    expect(forCode.slice(-2).map((n) => n.text)).toEqual(['For Cowork: draft the email', 'For Claude Code: rerun the tests']);
    expect(forCode).toHaveLength(20);
    // A note that is still new for the caller comes before a newer one that was collected already.
    const tight = makeStore().store;
    await tight.addNote('For Cowork: draft the summary');
    await tight.addNote('buy milk');
    // Claude Code collects "buy milk" and leaves the other one new for Cowork.
    expect((await tight.takeNotes({ reader: 'Claude Code', leave: ['For Cowork: '] })).map((n) => n.text)).toEqual(['For Cowork: draft the summary', 'buy milk']);
    expect(await tight.countUnreadNotes()).toBe(1);
    expect((await tight.takeNotes({ includeRead: true, peek: true, reader: 'Cowork', leave: ['For Claude Code: '], limit: 1 })).map((n) => n.text)).toEqual(['For Cowork: draft the summary']);
  });

  it('shows a caller its own new notes before the ones kept for somebody else', async () => {
    const { store } = makeStore();
    await store.addNote('order brake fluid');
    await store.addNote('For Claude Code: rerun the tests');
    for (let i = 1; i <= 20; i += 1) await store.addNote(`For Cowork: thing number ${i}`);
    const seen = await store.takeNotes({ reader: 'Claude Code', leave: ['For Cowork: '], limit: 20 });
    expect(seen).toHaveLength(20);
    // Oldest first, as always: the caller's two notes, then the newest of the others.
    expect(seen.slice(0, 3).map((n) => n.text)).toEqual(['order brake fluid', 'For Claude Code: rerun the tests', 'For Cowork: thing number 3']);
    expect(await store.countUnreadNotes()).toBe(20);
    // One kept note is not enough to hide an older one either.
    const tight = makeStore().store;
    await tight.addNote('buy milk');
    await tight.addNote('For Cowork: draft the summary');
    expect((await tight.takeNotes({ reader: 'Claude Code', leave: ['For Cowork: '], limit: 1 })).map((n) => n.text)).toEqual(['buy milk']);
    expect(await tight.countUnreadNotes()).toBe(1);
  });

  it('keeps a conversation per user with a bounded history', async () => {
    const { store, tick } = makeStore();
    for (let i = 0; i < LIMITS.turns; i += 1) {
      await store.appendTurns('alice', [{ role: i % 2 ? 'assistant' : 'user', text: `turn ${i}` }]);
      tick(1000);
    }
    await store.appendTurns('alice', [{ role: 'user', text: 'newest' }]);
    const conv = await store.getConversation('alice');
    expect(conv.turns).toHaveLength(LIMITS.turns);
    expect(conv.turns[conv.turns.length - 1]!.text).toBe('newest');
    expect((await store.getConversation('bob')).turns).toEqual([]);
    await store.appendTurns('bob', [{ role: 'user', text: 'hi from bob' }]);
    expect((await store.latestConversation())?.turns[0]!.text).toBe('hi from bob');
  });

  it('sets and clears conversation fields', async () => {
    const { store } = makeStore();
    await store.patchConversation('u', { model: 'claude-haiku-5-5', lastSpeech: 'Hello.' });
    await store.patchConversation('u', { pending: { turnId: 't1', startedAt: 1, done: false, remaining: '' } });
    expect(await store.getConversation('u')).toMatchObject({ model: 'claude-haiku-5-5', lastSpeech: 'Hello.', pending: { turnId: 't1' } });
    await store.patchConversation('u', { model: null, pending: null });
    const conv = await store.getConversation('u');
    expect(conv.model).toBeUndefined();
    expect(conv.pending).toBeUndefined();
    expect(conv.lastSpeech).toBe('Hello.');
  });

  it('finishes a background answer only for the turn that is still pending', async () => {
    const { store } = makeStore();
    const [, answer] = await store.appendTurns('u', [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'Start.', partial: true }]);
    await store.patchConversation('u', { pending: { turnId: answer!.id, startedAt: 1, done: false, remaining: '' } });
    await store.finishPending('u', 'some-other-turn', 'ignored', 'ignored');
    expect((await store.getConversation('u')).pending).toMatchObject({ done: false });
    await store.finishPending('u', answer!.id, 'Start. And finish.', ' And finish. ', 'It failed half way.');
    const conv = await store.getConversation('u');
    expect(conv.pending).toMatchObject({ done: true, remaining: 'And finish.', error: 'It failed half way.' });
    expect(conv.turns[1]).toMatchObject({ text: 'Start. And finish.' });
    expect(conv.turns[1]!.partial).toBeUndefined();
  });

  it('gives Claude only the current conversation', () => {
    const turn = (id: number, role: 'user' | 'assistant', at: number) => ({ id: `t${id}`, role, text: `text ${id}`, at });
    const hour = 60 * 60 * 1000;
    const conv = { resetAt: 0, updatedAt: 0, turns: [turn(1, 'user', hour), turn(2, 'assistant', hour + 1), turn(3, 'user', 7 * hour), turn(4, 'assistant', 7 * hour + 1)] };
    expect(contextTurns(conv, 7 * hour + 2).map((t) => t.id)).toEqual(['t3', 't4']);
    expect(contextTurns(conv, 12 * hour)).toEqual([]);
    expect(contextTurns({ ...conv, resetAt: 7 * hour }, 7 * hour + 2).map((t) => t.id)).toEqual([]);
    const many = { resetAt: 0, updatedAt: 0, turns: Array.from({ length: 31 }, (_, i) => turn(i, i % 2 ? 'assistant' : 'user', 1000 + i)) };
    const picked = contextTurns(many, 2000, { maxTurns: 6 });
    expect(picked[0]!.role).toBe('user');
    expect(picked.length).toBeLessThanOrEqual(6);
    expect(picked[picked.length - 1]!.id).toBe('t30');
  });

  it('counts requests and remembers the last problem', async () => {
    const { store } = makeStore();
    await store.bump('alexaRequests', { locale: 'en-GB', seq: 999 } as never);
    await store.bump('mcpCalls', { lastMcpClient: 'claude-code/9' });
    await store.recordError('claude', 'x'.repeat(900));
    const meta = await store.patchMeta({ skillId: 'amzn1.ask.skill.x' });
    expect(meta).toMatchObject({ alexaRequests: 1, mcpCalls: 1, locale: 'en-GB', lastMcpClient: 'claude-code/9', skillId: 'amzn1.ask.skill.x' });
    expect(meta.seq).toBe(0);
    expect(meta.lastError?.message.length).toBeLessThanOrEqual(500);
  });

  it('gives every record a different id even when many arrive at once', async () => {
    const { store } = makeStore();
    const made = await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => store.addMessage({ text: `m ${i}` })),
      ...Array.from({ length: 20 }, (_, i) => store.addNote(`n ${i}`)),
      ...Array.from({ length: 10 }, () => store.bump('mcpCalls')),
    ]);
    const ids = made.filter(Boolean).map((r) => (r as { id: string }).id);
    expect(new Set(ids).size).toBe(40);
    expect((await store.getMeta()).mcpCalls).toBe(10);
    expect(await store.listMessages()).toHaveLength(20);
  });

  it('keeps working after one operation fails', async () => {
    const { store } = makeStore();
    await expect(store.addMessage({ text: '' })).rejects.toThrow();
    expect((await store.addMessage({ text: 'still fine' })).id).toBe('m1');
  });
});
