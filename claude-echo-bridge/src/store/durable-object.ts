import { DurableObject } from 'cloudflare:workers';
import type {
  BridgeMeta,
  BridgeStoreApi,
  Conversation,
  ConversationPatch,
  ConversationTurn,
  Env,
  InboxNote,
  NewMessage,
  OutboxMessage,
  PairingState,
} from '../types';
import { BridgeStore } from './bridge-store';
import { serialized } from './serialized';

/**
 * The single Durable Object that owns all bridge state. A Durable Object runs one request at a
 * time and its storage is strongly consistent, so a message queued by a Claude is visible to the
 * Echo on the very next request (unlike an eventually consistent key-value store).
 *
 * Every public method is callable over RPC from the Worker: `env.BRIDGE.getByName('bridge').addMessage(...)`.
 */
export class BridgeDO extends DurableObject<Env> implements BridgeStoreApi {
  private readonly store: BridgeStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = serialized(
      new BridgeStore({
        get: <T>(key: string) => ctx.storage.get<T>(key),
        put: <T>(key: string, value: T) => ctx.storage.put(key, value),
        delete: (key: string) => ctx.storage.delete(key),
      }),
    );
  }

  addMessage(input: NewMessage): Promise<OutboxMessage> {
    return this.store.addMessage(input);
  }
  listMessages(opts?: { undeliveredOnly?: boolean; limit?: number }): Promise<OutboxMessage[]> {
    return this.store.listMessages(opts);
  }
  getMessage(id: string): Promise<OutboxMessage | null> {
    return this.store.getMessage(id);
  }
  markDelivered(ids: string[]): Promise<void> {
    return this.store.markDelivered(ids);
  }
  cancelMessage(id: string): Promise<boolean> {
    return this.store.cancelMessage(id);
  }
  answerQuestion(id: string, answer: string): Promise<OutboxMessage | null> {
    return this.store.answerQuestion(id, answer);
  }
  addNote(text: string): Promise<InboxNote> {
    return this.store.addNote(text);
  }
  takeNotes(opts?: { includeRead?: boolean; peek?: boolean; limit?: number; reader?: string; leave?: string[] }): Promise<InboxNote[]> {
    return this.store.takeNotes(opts);
  }
  countUnreadNotes(): Promise<number> {
    return this.store.countUnreadNotes();
  }
  getConversation(userKey: string): Promise<Conversation> {
    return this.store.getConversation(userKey);
  }
  appendTurns(
    userKey: string,
    turns: Array<Pick<ConversationTurn, 'role' | 'text' | 'partial'>>,
  ): Promise<ConversationTurn[]> {
    return this.store.appendTurns(userKey, turns);
  }
  updateTurn(userKey: string, turnId: string, text: string, partial: boolean): Promise<void> {
    return this.store.updateTurn(userKey, turnId, text, partial);
  }
  resetConversation(userKey: string): Promise<void> {
    return this.store.resetConversation(userKey);
  }
  patchConversation(userKey: string, patch: ConversationPatch): Promise<void> {
    return this.store.patchConversation(userKey, patch);
  }
  finishPending(userKey: string, turnId: string, fullText: string, remaining: string, error?: string): Promise<void> {
    return this.store.finishPending(userKey, turnId, fullText, remaining, error);
  }
  latestConversation(): Promise<Conversation | null> {
    return this.store.latestConversation();
  }
  pairingCode(): Promise<PairingState> {
    return this.store.pairingCode();
  }
  tryPair(skillId: string, digits: string): Promise<'paired' | 'wrong' | 'locked'> {
    return this.store.tryPair(skillId, digits);
  }
  unpair(): Promise<PairingState> {
    return this.store.unpair();
  }
  getMeta(): Promise<BridgeMeta> {
    return this.store.getMeta();
  }
  patchMeta(patch: Partial<BridgeMeta>): Promise<BridgeMeta> {
    return this.store.patchMeta(patch);
  }
  bump(counter: 'alexaRequests' | 'mcpCalls', patch?: Partial<BridgeMeta>): Promise<void> {
    return this.store.bump(counter, patch);
  }
  recordError(where: string, message: string): Promise<void> {
    return this.store.recordError(where, message);
  }
}
