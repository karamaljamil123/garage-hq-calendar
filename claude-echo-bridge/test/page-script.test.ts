import { describe, expect, it, vi } from 'vitest';
import { dashboardLists, dashboardPage } from '../src/web/pages';
import { buildStatus } from '../src/web/status';
import { makeDeps } from './helpers/deps';

const TOKEN = 'test-token-0123456789';
type Deps = ReturnType<typeof makeDeps>;
type Handler = (event?: unknown) => Promise<void>;

/** An open dashboard: its own script, running on a stand-in for the browser that writes down what becomes of the page. */
async function open(deps: Deps, path = `/app/${TOKEN}`) {
  const status = () => buildStatus(deps, { pairingCode: true });
  const html = await dashboardPage(await status(), 'https://echo.test', TOKEN, 'n').text();
  const log: string[] = [];
  const on: Record<string, Handler> = {};
  const net = { up: true, found: true };
  const element = (id: string) => ({
    value: '',
    innerHTML: '',
    addEventListener: (type: string, run: Handler) => void (on[`${id} ${type}`] = run),
    scrollIntoView: () => void log.push(`show ${id}`),
    querySelector(selector: string) {
      const name = /^\[data-([a-z]+)\]$/.exec(selector)![1]!;
      const found = new RegExp(` data-${name}="([^"]*)"`).exec(this.innerHTML);
      return found && { dataset: { [name]: found[1] } };
    },
  });
  const parts = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id!, element(id!)]));
  const document = {
    hidden: false,
    getElementById: (id: string) => parts.get(id) ?? null,
    querySelectorAll: () => [],
    addEventListener: (type: string, run: Handler) => void (on[type] = run),
  };
  const location = { pathname: path, reload: () => void log.push('reload') };
  // Like a browser: addresses are relative to the page, and the page may only call its own site.
  const fetch = async (to: string, init: { method?: string } = {}) => {
    const url = new URL(to, `https://echo.test${path}`);
    if (!net.up || url.origin !== 'https://echo.test') throw new TypeError('Load failed');
    if (url.pathname === '/api/unpair') await deps.store.unpair();
    const live = init.method === undefined && url.searchParams.get('part') === 'live';
    return { ok: net.found && (live || init.method === 'POST'), text: async () => (net.found && live ? dashboardLists(await status()) : 'Not found'), json: async () => ({}) };
  };
  class Element {
    dataset = { action: 'unpair' };
    closest = () => this;
  }
  const names = ['document', 'location', 'fetch', 'setInterval', 'scrollTo', 'confirm', 'Element'];
  new Function(...names, /<script nonce="n">([\s\S]*)<\/script>/.exec(html)![1]!)(
    document, location, fetch, (run: Handler) => void (on.timer = run), () => void log.push('top'), () => true, Element,
  );
  return { log, net, on, message: parts.get('text')!, live: parts.get('live')!, forget: () => on.click!({ target: new Element() }) };
}

async function pair({ store }: Deps) {
  expect(await store.tryPair('amzn1.ask.skill.mine', (await store.pairingCode()).code)).toBe('paired');
}

describe('an open dashboard', () => {
  it('redraws its middle and stays as it is while no setup step is done', async () => {
    const deps = makeDeps();
    const page = await open(deps);
    await deps.store.addMessage({ from: 'Claude', text: 'The kettle has boiled.' });
    await page.on.timer!();
    expect(page.live.innerHTML).toContain('The kettle has boiled.');
    await page.on.visibilitychange!();
    expect(page.log).toEqual([]);
  });

  it.each([`/app/${TOKEN}`, `//app/${TOKEN}`])('is made anew, from the top, once a step is done (%s)', async (path) => {
    for (const event of ['timer', 'visibilitychange']) {
      const deps = makeDeps();
      const page = await open(deps, path);
      await pair(deps);
      await page.on[event]!();
      expect(page.log, event).toEqual(['top', 'reload']);
    }
    const deps = makeDeps();
    await pair(deps);
    const page = await open(deps, path);
    await page.forget();
    await vi.waitFor(() => expect(page.log).toEqual(['top', 'reload']));
  });

  it('keeps a half-typed message, and is made anew after it is sent', async () => {
    const deps = makeDeps();
    const page = await open(deps);
    page.message.value = 'The bread is';
    await pair(deps);
    await page.on.timer!();
    expect(page.live.innerHTML).toContain('Echo connected');
    expect(page.log).toEqual([]);
    await page.on['send click']!();
    await page.on.timer!();
    expect(page.log).toEqual(['show sent', 'top', 'reload']);
  });

  it('keeps what it shows while the bridge cannot be reached', async () => {
    const deps = makeDeps();
    const page = await open(deps);
    page.message.value = 'The bread is';
    await pair(deps);
    await page.on.timer!();
    page.message.value = '';
    for (const trouble of ['up', 'found'] as const) {
      page.net[trouble] = false;
      await page.on.timer!();
      expect(page.live.innerHTML, trouble).toContain('Echo connected');
      expect(page.log, trouble).toEqual([]);
      page.net[trouble] = true;
    }
  });
});
