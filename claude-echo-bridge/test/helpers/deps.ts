import { BridgeStore } from '../../src/store/bridge-store';
import { MemoryKV } from '../../src/store/memory';
import { serialized } from '../../src/store/serialized';
import type { Deps, Env, Notifier, NotifyResult, VoiceBrain, VoiceReply, VoiceReplyRequest } from '../../src/types';

export interface TestDeps extends Deps {
  store: BridgeStore;
  /** Promises handed to waitUntil, so tests can await background work. */
  background: Promise<unknown>[];
  /** Advance the fake clock. */
  tick(ms: number): void;
  /** Requests the fake brain received. */
  brainCalls: VoiceReplyRequest[];
  /** Messages the fake notifier was asked to push. */
  notified: string[];
  settle(): Promise<void>;
}

export interface TestDepsOptions {
  env?: Partial<Env>;
  /** Scripted brain. Default: echoes "You said: <text>" as a complete answer. */
  brain?: Partial<VoiceBrain> & { reply?: (req: VoiceReplyRequest) => Promise<VoiceReply> };
  brainAvailable?: boolean;
  notifyMethods?: string[];
  notifyResults?: NotifyResult[];
  startTime?: number;
  fetch?: typeof fetch;
}

export function makeDeps(options: TestDepsOptions = {}): TestDeps {
  let clock = options.startTime ?? Date.UTC(2026, 11, 30, 12, 0, 0);
  const now = () => clock;
  const store = serialized(new BridgeStore(new MemoryKV(), now));
  const background: Promise<unknown>[] = [];
  const brainCalls: VoiceReplyRequest[] = [];
  const notified: string[] = [];

  const brain: VoiceBrain = {
    available: options.brainAvailable ?? true,
    async reply(req) {
      brainCalls.push(req);
      if (options.brain?.reply) return options.brain.reply(req);
      const fullText = `You said: ${req.text}`;
      return { spoken: fullText, complete: true, rest: Promise.resolve({ fullText }) };
    },
  };

  const notifier: Notifier = {
    methods: options.notifyMethods ?? [],
    async notify(message) {
      notified.push(message.id);
      return options.notifyResults ?? [];
    },
  };

  const env = { BRIDGE_TOKEN: 'test-token', ...options.env } as Env;

  return {
    env,
    store,
    brain,
    notifier,
    waitUntil: (p) => {
      background.push(p.catch(() => undefined));
    },
    now,
    fetch: options.fetch ?? (async () => new Response('not mocked', { status: 599 })),
    background,
    tick: (ms) => {
      clock += ms;
    },
    brainCalls,
    notified,
    settle: async () => {
      while (background.length) await background.shift();
    },
  };
}
