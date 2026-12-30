// Query state: QueryContext class + context stack.
// Ported from pi-claude-bridge verbatim.

import type { Api, AssistantMessage, AssistantMessageEventStream, Model } from '@earendil-works/pi-ai';

import { NOOP_BRIDGE_LOGGER, type BridgeLogger } from './debug.js';
import type { McpResult } from './extract-tool-results.js';
import type { SessionStore } from './session-store.js';

export interface PendingToolCall {
  toolName: string;
  resolve: (result: McpResult) => void;
}

type StreamingBlock = AssistantMessage['content'][number] & { index?: number; partialJson?: string };

export class QueryContext {
  // Query-scoped (fully isolated per query)
  activeQuery: unknown = null;
  currentPiStream: AssistantMessageEventStream | null = null;
  latestCursor = 0;
  pendingToolCalls = new Map<string, PendingToolCall>();
  unstableSnapshot?: ReadonlyMap<string, string>;
  entryIndexSnapshot?: ReadonlyMap<string, string>;
  queuedGuards = new WeakMap<McpResult, () => Promise<() => void>>();
  queuedReminder?: McpResult;
  pendingResults = new Map<string, McpResult>();
  turnToolCallIds: string[] = [];
  nextHandlerIdx = 0;
  toolNames = new Map<string, string>();
  settledCalls = new Set<string>();
  // Model-swap bookkeeping: which claude-bridge model and pi session own this
  // query, how to abort it, and whether it was released for a model swap.
  modelId: string | null = null;
  sessionId: string | undefined = undefined;
  abort: (() => void) | null = null;
  fail: ((error: unknown) => void) | null = null;
  released = false;
  sessions: SessionStore | null = null;
  logger: Pick<BridgeLogger, 'debug' | 'diagDump'> = NOOP_BRIDGE_LOGGER;
  policy = '';
  cacheDiagnostics: Record<string, string | number | boolean> = {};

  // Per-turn (reset together)
  turnOutput: AssistantMessage | null = null;
  turnStarted = false;
  turnSawStreamEvent = false;
  turnSawToolCall = false;

  get turnBlocks(): StreamingBlock[] {
    if (!this.turnOutput) throw new Error('turnBlocks accessed before resetTurnState');
    return this.turnOutput.content as StreamingBlock[];
  }

  resetTurnState(model: Model<Api>): void {
    this.turnOutput = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    this.turnStarted = false;
    this.turnSawStreamEvent = false;
    this.turnSawToolCall = false;
  }
}

/** Per-runtime stack of active query contexts; replaces module-global state. */
export class QueryState {
  private _ctx = new QueryContext();
  private readonly contextStack: QueryContext[] = [];

  ctx(): QueryContext {
    return this._ctx;
  }

  stackDepth(): number {
    return this.contextStack.length;
  }

  pushContext(): void {
    if (!this._ctx.activeQuery) throw new Error('pushContext() called with no active query');
    this.contextStack.push(this._ctx);
    this._ctx = new QueryContext();
  }

  popContext(): void {
    if (this.contextStack.length === 0) throw new Error('popContext() called with empty stack');
    this._ctx = this.contextStack.pop()!;
  }

  /** Stop `c` being the shared context, so a released query winding down on it
   *  cannot make later queries look reentrant or share its state. */
  detachContext(c: QueryContext): void {
    if (this._ctx === c) this._ctx = new QueryContext();
  }

  resetStack(): void {
    this._ctx = new QueryContext();
    this.contextStack.length = 0;
  }
}
