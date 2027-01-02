import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';
import { makeDeps } from './helpers/deps';

// The runtime provides this module; the routes only need it to exist.
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const TOKEN = 'test-token-0123456789';

/** The Worker as it is deployed, with one in-memory store for each name it asks for. */
function bridge(env: Partial<Env> = {}) {
  const stores = new Map<string, unknown>();
  const getByName = (name: string) => {
    if (!stores.has(name)) stores.set(name, makeDeps().store);
    return stores.get(name);
  };
  const background: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void background.push(promise) } as unknown as ExecutionContext;
  const all = { BRIDGE: { getByName }, BRIDGE_TOKEN: TOKEN, ...env } as unknown as Env;
  const fetch = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://echo.test${path}`, init), all, ctx);
  return { fetch, stores };
}

describe('the addresses of the bridge', () => {
  it('give the dashboard and its parts to the token only', async () => {
    const { fetch } = bridge();
    for (const part of ['', '?part=live', '?part=voice-model']) {
      expect((await fetch(`/app/${TOKEN}${part}`)).status, part).toBe(200);
      const refused = await fetch(`/app/not-the-token-0123456789${part}`);
      expect(refused.status, part).toBe(404);
      expect(await refused.text()).toBe('Not found');
    }
    const file = await fetch(`/app/${TOKEN}?part=voice-model`);
    expect(file.headers.get('content-disposition')).toContain('voice-model.json');
    expect(JSON.parse(await file.text()).interactionModel.languageModel.invocationName).toBe('claude bridge');
    const renamed = await bridge({ SKILL_NAME: 'Garage Helper' }).fetch(`/app/${TOKEN}?part=voice-model`);
    expect(JSON.parse(await renamed.text()).interactionModel.languageModel.invocationName).toBe('garage helper');
  });

  it('keep everything in one store, and start empty under another name', async () => {
    const say = { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{"text":"Hello."}' };
    for (const [setting, name] of [[undefined, 'bridge'], ['', 'bridge'], [' second ', 'second']] as const) {
      const { fetch, stores } = bridge({ BRIDGE_STORE: setting });
      expect((await fetch('/api/say', say)).status).toBe(200);
      expect((await fetch(`/app/${TOKEN}`)).status).toBe(200);
      expect([...stores.keys()]).toEqual([name]);
    }
  });
});
