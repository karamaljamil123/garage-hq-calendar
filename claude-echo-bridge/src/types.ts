/**
 * Shared contracts for the Claude <-> Echo bridge.
 * Every module builds against these types; keep them runtime-free.
 */

// ---------------------------------------------------------------------------
// Environment (Cloudflare Worker bindings, vars and secrets)
// ---------------------------------------------------------------------------

export interface Env {
  /** Durable Object namespace holding all bridge state, in one object. */
  BRIDGE: DurableObjectNamespace;
  /** Optional. The name of that object, default "bridge". A new name starts with an empty bridge. */
  BRIDGE_STORE?: string;

  /** Secret. Shared token that protects the MCP endpoint, the REST API and the dashboard. Required. */
  BRIDGE_TOKEN?: string;
  /** Secret. Claude API key. Optional: without it the Echo still relays messages and notes. */
  ANTHROPIC_API_KEY?: string;
  /** Optional. Alexa skill id (amzn1.ask.skill....). When unset, a skill is paired by saying the dashboard's pairing code. */
  ALEXA_SKILL_ID?: string;

  /** Optional. The words that open the skill, when its invocation name was changed from "Claude Bridge". */
  SKILL_NAME?: string;

  /** Optional. Default Claude model id for voice replies. */
  CLAUDE_MODEL?: string;
  /** Optional. low | medium | high. Default low (voice replies must be quick). */
  CLAUDE_EFFORT?: string;
  /** Optional. "on" lets voice Claude search the web (billed per search by Anthropic). */
  WEB_SEARCH?: string;
  /** Optional. Extra instructions appended to the voice system prompt (name, location, preferences). */
  VOICE_INSTRUCTIONS?: string;

  /** Optional push add-on: Voice Monkey API token + device id make the Echo speak immediately. */
  VOICEMONKEY_TOKEN?: string;
  VOICEMONKEY_DEVICE?: string;
  /** Optional push add-on: Alexa skill messaging credentials for Proactive Events notifications. */
  ALEXA_CLIENT_ID?: string;
  ALEXA_CLIENT_SECRET?: string;

  /** Local development only: "off" skips Alexa signature verification. Never set in production. */
  ALEXA_VERIFY?: string;
  /** Tests only: override the Claude API base URL. */
  ANTHROPIC_BASE_URL?: string;
  /** Tests only: override the URL prefix Alexa signing certificates must come from. */
  ALEXA_CERT_URL_PREFIX?: string;
}

// ---------------------------------------------------------------------------
// Stored records
// ---------------------------------------------------------------------------

/** Something a Claude wants said on the Echo (optionally a question that expects a spoken answer). */
export interface OutboxMessage {
  /** Short id, e.g. "m12". */
  id: string;
  /** Who is speaking, e.g. "Claude Code", "Claude", "Cowork". Spoken aloud. */
  from: string;
  /** Plain text to speak. */
  text: string;
  kind: 'message' | 'question';
  urgent: boolean;
  createdAt: number;
  /** Set when the Echo has spoken it. */
  deliveredAt?: number;
  /** Questions only: the user's spoken answer. */
  answer?: string;
  answeredAt?: number;
  /**
   * Optional grouping key. A new message replaces any not-yet-spoken message with the same tag
   * (used so repeated "Claude Code finished" hooks do not pile up).
   */
  tag?: string;
  /** Messages only: news that goes stale. If it has not been spoken by then, it is dropped unheard. */
  expiresAt?: number;
}

/** Something the user said to the Echo that is meant for their Claudes. */
export interface InboxNote {
  /** Short id, e.g. "n7". */
  id: string;
  text: string;
  createdAt: number;
  /** Set when a Claude fetched it through the connector. */
  readAt?: number;
  /** Label of the Claude that fetched it. */
  readBy?: string;
}

export interface ConversationTurn {
  /** Short id, e.g. "t31". */
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  /** Assistant turn still being generated in the background. */
  partial?: boolean;
}

/** The rest of an answer that did not fit inside Alexa's response deadline. */
export interface PendingAnswer {
  /** Turn id the answer belongs to. */
  turnId: string;
  startedAt: number;
  /** True once generation finished (successfully or not). */
  done: boolean;
  /** Text not yet spoken. */
  remaining: string;
  /** Set when generation failed. */
  error?: string;
}

export interface Conversation {
  turns: ConversationTurn[];
  updatedAt: number;
  /** Turns before this time are not sent to Claude ("start over"). */
  resetAt: number;
  /** Model the user picked by voice; overrides the configured default. */
  model?: string;
  pending?: PendingAnswer;
  /** Last thing the Echo said, for "repeat that". */
  lastSpeech?: string;
  /** That speech was a reply from Claude that ended with a question. */
  lastAsked?: boolean;
}

export interface ConversationPatch {
  model?: string | null;
  pending?: PendingAnswer | null;
  lastSpeech?: string | null;
  lastAsked?: boolean;
}

export interface PairingState {
  code: string;
  /** Set while attempts are paused after too many wrong codes. */
  lockedUntil?: number;
}

export interface BridgeMeta {
  seq: number;
  /** Alexa skill id this bridge is paired with (by pairing code; ALEXA_SKILL_ID overrides it). */
  skillId?: string;
  /** While no skill is paired: the six digits the owner reads from the dashboard and says to the Echo. */
  pairCode?: string;
  /** Wrong pairing codes heard since `pairFailsSince`. */
  pairFails?: number;
  pairFailsSince?: number;
  /** After too many wrong codes, no attempt is accepted until this time. */
  pairLockedUntil?: number;
  /** Alexa user id of the person who uses the skill (needed for push notifications). */
  ownerUserId?: string;
  /** Regional Alexa API endpoint seen on the last request. */
  apiEndpoint?: string;
  locale?: string;
  lastAlexaAt?: number;
  lastAlexaRequest?: string;
  lastMcpAt?: number;
  lastMcpClient?: string;
  alexaRequests: number;
  mcpCalls: number;
  lastError?: { at: number; where: string; message: string };
}

// ---------------------------------------------------------------------------
// Storage API (implemented by BridgeStore; exposed over RPC by the Durable Object)
// ---------------------------------------------------------------------------

export interface NewMessage {
  from?: string;
  text: string;
  kind?: 'message' | 'question';
  urgent?: boolean;
  tag?: string;
  /** Messages only: drop it if nobody has heard it after this long. */
  ttlMs?: number;
}

export interface BridgeStoreApi {
  // Claude -> Echo
  addMessage(input: NewMessage): Promise<OutboxMessage>;
  /** Newest last. undeliveredOnly defaults to false. */
  listMessages(opts?: { undeliveredOnly?: boolean; limit?: number }): Promise<OutboxMessage[]>;
  getMessage(id: string): Promise<OutboxMessage | null>;
  markDelivered(ids: string[]): Promise<void>;
  /** Removes a message that has not been spoken yet. Returns false when it is unknown or already spoken. */
  cancelMessage(id: string): Promise<boolean>;
  /** Stores the spoken answer on a question. Returns null when the id is unknown or not a question. */
  answerQuestion(id: string, answer: string): Promise<OutboxMessage | null>;

  // Echo -> Claude
  addNote(text: string): Promise<InboxNote>;
  /**
   * Returns notes, oldest first. By default only unread ones, and marks them read
   * (so two Claudes do not both act on the same note). `peek` leaves them unread.
   */
  /** `leave`: new notes whose text starts with one of these are returned but not marked collected. */
  takeNotes(opts?: { includeRead?: boolean; peek?: boolean; limit?: number; reader?: string; leave?: string[] }): Promise<InboxNote[]>;
  countUnreadNotes(): Promise<number>;

  // Voice conversation
  getConversation(userKey: string): Promise<Conversation>;
  /** Appends turns (ids are assigned) and returns them. */
  appendTurns(userKey: string, turns: Array<Pick<ConversationTurn, 'role' | 'text' | 'partial'>>): Promise<ConversationTurn[]>;
  /** Replaces the text of a turn (used when a background answer completes). */
  updateTurn(userKey: string, turnId: string, text: string, partial: boolean): Promise<void>;
  resetConversation(userKey: string): Promise<void>;
  /** Sets fields on the conversation; null clears a field. */
  patchConversation(userKey: string, patch: ConversationPatch): Promise<void>;
  /**
   * Called when a background answer finishes: stores the full text on the turn and, only if that
   * turn is still the pending one, marks the pending answer done with what is left to speak.
   */
  finishPending(userKey: string, turnId: string, fullText: string, remaining: string, error?: string): Promise<void>;
  /** Most recent conversation across users (for the connector's transcript tool). */
  latestConversation(): Promise<Conversation | null>;

  // Pairing with the Alexa skill
  /** The code to show the owner while no skill is paired (created on first use), and any pause in force. */
  pairingCode(): Promise<PairingState>;
  /** One spoken six-digit attempt from a verified skill. Pairs that skill when the code matches. */
  tryPair(skillId: string, digits: string): Promise<'paired' | 'wrong' | 'locked'>;
  /** Forgets the paired skill, lifts any pause and issues a fresh code. */
  unpair(): Promise<PairingState>;

  // Meta
  getMeta(): Promise<BridgeMeta>;
  patchMeta(patch: Partial<BridgeMeta>): Promise<BridgeMeta>;
  /** Increments a counter and applies a meta patch in the same step. */
  bump(counter: 'alexaRequests' | 'mcpCalls', patch?: Partial<BridgeMeta>): Promise<void>;
  recordError(where: string, message: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Voice replies (Claude API)
// ---------------------------------------------------------------------------

export interface VoiceReplyRequest {
  /** Earlier turns, oldest first (already trimmed). */
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** What the user just said. */
  text: string;
  /** Model id to use. */
  model: string;
  /** Milliseconds the caller can wait for the spoken part. */
  deadlineMs: number;
  /** Extra context for the system prompt (pending messages, locale...). */
  context?: { locale?: string; waitingMessages?: OutboxMessage[]; extraInstructions?: string };
}

export interface VoiceOutcome {
  /** Everything Claude wrote (raw text; may be partial when `error` is set). */
  fullText: string;
  /** Set when generation failed: a sentence fit to speak, and a technical detail for the dashboard. */
  error?: { speak: string; detail: string };
  /** True when the request was declined. */
  refused?: boolean;
}

export interface VoiceReply {
  /**
   * Raw text ready when the deadline hit: the whole answer when `complete`, otherwise the
   * complete sentences so far (always a prefix of the final text; may be empty).
   */
  spoken: string;
  /** True when generation ended before the deadline. */
  complete: boolean;
  /** Resolves once generation ends (immediately when complete). Never rejects. */
  rest: Promise<VoiceOutcome>;
}

export interface VoiceBrain {
  /** True when a Claude API key is configured. */
  readonly available: boolean;
  reply(req: VoiceReplyRequest): Promise<VoiceReply>;
}

// ---------------------------------------------------------------------------
// Push notifications (optional add-ons)
// ---------------------------------------------------------------------------

export interface NotifyResult {
  /** Adapter name, e.g. "voicemonkey", "proactive-events". */
  via: string;
  ok: boolean;
  /** "spoken" = the Echo said it aloud now; "ring" = notification indicator only. */
  effect?: 'spoken' | 'ring';
  detail?: string;
}

export interface Notifier {
  /** Names of configured adapters, e.g. ["voicemonkey"]. Empty when none. */
  readonly methods: string[];
  /** Tries every configured adapter. Never throws. */
  notify(message: OutboxMessage, meta: BridgeMeta): Promise<NotifyResult[]>;
}

// ---------------------------------------------------------------------------
// Status snapshot (dashboard, GET /api/status, the echo_status tool)
// ---------------------------------------------------------------------------

export interface StatusSnapshot {
  now: number;
  /** The words that open the skill ("Alexa, open ..."). */
  skillName: string;
  /** True when BRIDGE_TOKEN is configured and long enough. */
  tokenConfigured: boolean;
  /** True when a Claude API key is configured (live voice answers work). */
  claudeConfigured: boolean;
  /** Default model id used for voice answers. */
  model: string;
  webSearch: boolean;
  /** Paired Alexa skill id, if any, and where it came from. */
  skillId?: string;
  skillIdSource?: 'env' | 'paired';
  /** Present while no skill is paired. `code` (the digits to say to the Echo) only for the dashboard. */
  pairing?: { code?: string; lockedUntil?: number };
  /** Signature verification is on unless ALEXA_VERIFY=off (development only). */
  alexaVerification: boolean;
  /** Configured push add-ons, e.g. ["voicemonkey"]. */
  pushMethods: string[];
  lastAlexaAt?: number;
  lastAlexaRequest?: string;
  lastMcpAt?: number;
  lastMcpClient?: string;
  alexaRequests: number;
  mcpCalls: number;
  locale?: string;
  lastError?: { at: number; where: string; message: string };
  /** Messages not yet spoken on the Echo. */
  waitingMessages: number;
  /** Questions spoken or queued that have no answer yet. */
  openQuestions: number;
  /** Voice notes no Claude has fetched yet. */
  unreadNotes: number;
  recentMessages: OutboxMessage[];
  recentNotes: InboxNote[];
  recentTurns: ConversationTurn[];
}

// ---------------------------------------------------------------------------
// Request-scoped dependencies handed to route handlers
// ---------------------------------------------------------------------------

export interface Deps {
  env: Env;
  store: BridgeStoreApi;
  brain: VoiceBrain;
  notifier: Notifier;
  /** Schedules work that may outlive the HTTP response. */
  waitUntil(promise: Promise<unknown>): void;
  now(): number;
  fetch: typeof fetch;
}
