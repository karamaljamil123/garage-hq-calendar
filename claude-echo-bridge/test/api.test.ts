import { describe, expect, it } from 'vitest';
import { readBodyCapped } from '../src/util';
import { apiInbox, apiNewPairingCode, apiSay, apiStatus, apiUnpair } from '../src/web/api';
import { TEST_SKILL_ID } from './helpers/alexa-requests.mjs';
import { makeDeps } from './helpers/deps';

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request('https://b.test/x', { method: 'POST', body, headers, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit);

/** A body sent in pieces with no stated length; records how far it was read. */
function chunked(pieces: Uint8Array[]) {
  const state = { sent: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.sent >= pieces.length) controller.close();
      else controller.enqueue(pieces[state.sent++]!);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe('request bodies', () => {
  it('are read whole when they fit', async () => {
    expect(await readBodyCapped(post('héllo'), 100)).toBe('héllo');
    expect(await readBodyCapped(post(null), 100)).toBe('');
    expect(await readBodyCapped(post('x'.repeat(100)), 100)).toBe('x'.repeat(100));
    // A character split between two pieces is put back together.
    const bytes = new TextEncoder().encode('price: 5 € today');
    const { stream } = chunked([bytes.slice(0, 10), bytes.slice(10)]);
    expect(await readBodyCapped(post(stream), 100)).toBe('price: 5 € today');
  });

  it('are refused past the limit, without reading the rest', async () => {
    expect(await readBodyCapped(post('x'.repeat(101)), 100)).toBeNull();
    expect(await readBodyCapped(post('small', { 'content-length': '5000' }), 100)).toBeNull();
    const piece = new Uint8Array(50).fill(120);
    const { stream, state } = chunked(Array.from({ length: 40 }, () => piece));
    expect(await readBodyCapped(post(stream), 120)).toBeNull();
    expect(state.cancelled).toBe(true);
    expect(state.sent).toBeLessThan(10);
  });
});

describe('HTTP API', () => {
  it('does not queue a message from an oversized request', async () => {
    const deps = makeDeps();
    const res = await apiSay(deps, post(JSON.stringify({ text: 'x'.repeat(70_000) })));
    expect(res.status).toBe(400);
    expect(await deps.store.listMessages()).toEqual([]);
    expect((await apiSay(deps, post(JSON.stringify({ text: 'Fits.' })))).status).toBe(200);
  });

  it('forgets the paired skill and issues new pairing codes', async () => {
    const deps = makeDeps();
    const first = (await deps.store.pairingCode()).code;
    const renewed = await apiNewPairingCode(deps);
    expect(await renewed.json()).toEqual({ ok: true, note: 'The dashboard shows the new pairing code.' });
    const second = (await deps.store.pairingCode()).code;
    expect(second).not.toBe(first);

    await deps.store.tryPair(TEST_SKILL_ID, second);
    const refused = await apiNewPairingCode(deps);
    expect(refused.status).toBe(409);
    expect((await deps.store.getMeta()).skillId).toBe(TEST_SKILL_ID);

    const unpaired = await apiUnpair(deps);
    expect(await unpaired.json()).toEqual({ ok: true, note: 'Unpaired. The dashboard shows the new pairing code to say to the Echo.' });
    expect((await deps.store.getMeta()).skillId).toBeUndefined();
    expect((await deps.store.pairingCode()).code).toMatch(/^[1-9]{6}$/);
  });

  it('keeps the pairing code out of the status, and has none to renew when the skill is named in the settings', async () => {
    const deps = makeDeps();
    const { code } = await deps.store.pairingCode();
    expect(await (await apiStatus(deps)).text()).not.toContain(code);

    const fixed = makeDeps({ env: { ALEXA_SKILL_ID: 'amzn1.ask.skill.from-settings' } });
    await fixed.store.patchMeta({ ownerUserId: 'amzn1.ask.account.OWNER' });
    expect((await apiNewPairingCode(fixed)).status).toBe(409);
    expect((await fixed.store.getMeta()).ownerUserId).toBe('amzn1.ask.account.OWNER');
    expect(await (await apiUnpair(fixed)).json()).toMatchObject({ note: 'ALEXA_SKILL_ID is set, so that skill stays the only one accepted.' });
  });
});

describe('GET /api/inbox', () => {
  const inbox = async (deps: ReturnType<typeof makeDeps>, query: string) => {
    const res = await apiInbox(deps, new URL(`https://b.test/api/inbox${query}`));
    return ((await res.json()) as { notes: Array<{ text: string; readAt?: number; readBy?: string }> }).notes;
  };
  const three = async () => {
    const deps = makeDeps();
    for (const text of ['Buy oat milk', 'For Cowork: Draft the email', 'For Claude Code: Rerun the tests']) await deps.store.addNote(text);
    return deps;
  };

  it('looks without collecting', async () => {
    const deps = await three();
    expect(await inbox(deps, '')).toHaveLength(3);
    expect(await deps.store.countUnreadNotes()).toBe(3);
  });

  it('collects only the notes addressed to nobody when the caller does not say which Claude it is', async () => {
    const deps = await three();
    expect((await inbox(deps, '?collect=1')).map((n) => n.text)).toEqual(['Buy oat milk', 'For Cowork: Draft the email', 'For Claude Code: Rerun the tests']);
    const after = await inbox(deps, '?all=1');
    expect(after.map((n) => n.readBy)).toEqual(['Bridge API', undefined, undefined]);
  });

  it('collects a note addressed to one Claude for that Claude alone', async () => {
    const deps = await three();
    await inbox(deps, '?collect=1&from=Claude%20Code');
    expect((await inbox(deps, '?all=1')).map((n) => n.readBy)).toEqual(['Claude Code', undefined, 'Claude Code']);
    expect((await inbox(deps, '?collect=1&from=Cowork')).map((n) => n.text)).toEqual(['For Cowork: Draft the email']);
    expect(await deps.store.countUnreadNotes()).toBe(0);
  });
});
