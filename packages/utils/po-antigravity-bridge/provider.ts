// The antigravity-bridge provider. Each Pi conversation owns its ACP session.
// A tool call Antigravity makes through the bridge MCP server ends
// the Pi generation with toolUse while the ACP prompt stays open; Pi's next
// call returns the results to the waiting MCP requests and the prompt continues.

import type * as acp from '@agentclientprotocol/sdk';
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
  Tool,
  ToolCall,
} from '@earendil-works/pi-ai';
import * as piAi from '@earendil-works/pi-ai';
import { Duration, Effect, Option } from 'effect';

import {
  BridgeCloseTimeoutMs,
  deniedPermission,
  FolderProcess,
  type AgyConnection,
  type AgyProcessSpawner,
  type SpawnOptions,
} from './acp.js';
import { usesStandardBridgeProfile, type Config } from './config.js';
import { debug, warn } from './debug.js';
import { extractAllToolResults, type McpResult } from './extract-tool-results.js';
import type { BridgeFileSystem } from './fs.js';
import { bridgeArgs, bridgeHome, prepareHome } from './home.js';
import {
  createBridgeMcpHost,
  wireName,
  type BridgeMcpHost,
  type BridgeMcpServer,
  type McpServerCapabilities,
  type PendingCall,
} from './mcp-server.js';
import { DEFAULT_MODEL_ID, costFor, findConfigOption, selectOptions, thoughtLevelFor } from './models.js';
import {
  CONTINUE_PROMPT,
  REFUSED_PROMPT,
  SUBAGENT_PROMPT,
  fingerprint,
  promptBlocks,
  systemPromptText,
} from './prompt.js';
import { normalizeBridgeContext } from './transcript.js';

// MCP reads declarations once per session. Compare by wire name without reordering the
// advertised tools. Stable sorting keeps the first-wins rule for colliding names.
function toolDeclarationsKey(tools: readonly Tool[]): string {
  const declarations = tools.map(({ name, description, parameters }) => ({
    wire: wireName(name),
    name,
    description,
    parameters,
  }));
  declarations.sort((a, b) => (a.wire < b.wire ? -1 : a.wire > b.wire ? 1 : 0));
  return JSON.stringify(declarations);
}

const _piAi = piAi as Record<string, unknown> & typeof piAi;
const newAssistantMessageEventStream: () => AssistantMessageEventStream =
  typeof _piAi.createAssistantMessageEventStream === 'function'
    ? (_piAi.createAssistantMessageEventStream as () => AssistantMessageEventStream)
    : () => new (_piAi.AssistantMessageEventStream as new () => AssistantMessageEventStream)();

type PiEvent = Parameters<AssistantMessageEventStream['push']>[0];
type ConfigOption = { id?: string; currentValue?: unknown };
type PromptEntry = {
  settled: Promise<void>;
  turn: Turn;
  ending?: Promise<void>;
  awaitingAnswer: boolean;
  hasAnswer?: boolean;
  active?: boolean;
  /** Antigravity launched a native subagent, which cannot reach Pi, during this prompt. */
  subagent?: boolean;
  /** The bridge refused one of Antigravity's built-in tools during this prompt; agy ends its turn after that. */
  refused?: boolean;
  /** Follow-up prompts already sent because Antigravity ended its turn mid-task. */
  continues: number;
};

function missingSession(error: unknown, id: string): boolean {
  if (!(error instanceof Error)) return false;
  const rpc = error as Error & { code?: number; data?: { sessionId?: string } };
  return (rpc.code === -32002 && rpc.data?.sessionId === id) || /^Session not found(?:\s*:|$)/i.test(error.message);
}

/** How long a cancelled ACP prompt may take to settle before its generation is retired. */
export const BridgeCancelTimeoutMs = 2_000;
/** session/cancel is a notification; never let a wedged transport delay failing pending tool calls. */
const CANCEL_SEND_MS = 250;

/** Pi records a stopped tool as an error result such as "Operation aborted". Never resume agy on one. */
function abortedResult(result: McpResult): boolean {
  return (
    result.isError === true && result.content.some((block) => block.type === 'text' && /\baborted\b/i.test(block.text))
  );
}
const MAX_CONTINUES = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
// Antigravity can only see images and videos through its own read_file, which asks before reading outside the workspace.
const MEDIA_FILE = /\.(png|jpe?g|gif|webp|heic|avif|bmp|mp4|mov|webm|mkv|m4v|avi|mpe?g)$/i;

/** A read_file call whose every target is an image or video. Text stays on Pi's read tool. */
export function mediaRead(toolCall: acp.ToolCallUpdate): boolean {
  const paths = (toolCall.locations ?? []).map((location) => location.path);
  return (
    (toolCall as { name?: unknown }).name === 'read_file' &&
    paths.length > 0 &&
    paths.every((path) => MEDIA_FILE.test(path))
  );
}

/** One Pi generation: Pi assistant events built from ACP updates. */
export class Turn {
  readonly output: AssistantMessage;
  finished = false;
  cleanup = () => {};
  private started = false;
  private open: number | undefined;

  constructor(
    private readonly stream: AssistantMessageEventStream,
    readonly model: Model<Api>,
    readonly beforeSend?: BridgeOptions['poBeforeSend'],
  ) {
    this.output = {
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
  }

  private push(event: PiEvent): void {
    this.stream.push(event);
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    this.push({ type: 'start', partial: this.output });
  }

  private close(): void {
    if (this.open === undefined) return;
    const index = this.open;
    const block = this.output.content[index]!;
    this.open = undefined;
    if (block.type === 'text')
      this.push({ type: 'text_end', contentIndex: index, content: block.text, partial: this.output });
    else if (block.type === 'thinking')
      this.push({ type: 'thinking_end', contentIndex: index, content: block.thinking, partial: this.output });
  }

  append(kind: 'text' | 'thinking', delta: string): void {
    if (this.finished || !delta) return;
    this.start();
    if (this.open === undefined || this.output.content[this.open]!.type !== kind) {
      this.close();
      this.output.content.push(kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' });
      this.open = this.output.content.length - 1;
      this.push({
        type: kind === 'text' ? 'text_start' : 'thinking_start',
        contentIndex: this.open,
        partial: this.output,
      });
    }
    const block = this.output.content[this.open]!;
    if (block.type === 'text') block.text += delta;
    else if (block.type === 'thinking') block.thinking += delta;
    this.push({
      type: kind === 'text' ? 'text_delta' : 'thinking_delta',
      contentIndex: this.open,
      delta,
      partial: this.output,
    });
  }

  toolCall(id: string, name: string, args: Record<string, unknown>): void {
    if (this.finished) return;
    this.start();
    this.close();
    const toolCall: ToolCall = { type: 'toolCall', id, name, arguments: args as ToolCall['arguments'] };
    this.output.content.push(toolCall);
    const contentIndex = this.output.content.length - 1;
    this.push({ type: 'toolcall_start', contentIndex, partial: this.output });
    this.push({ type: 'toolcall_end', contentIndex, toolCall, partial: this.output });
  }

  finish(reason: 'stop' | 'length' | 'toolUse'): void {
    if (this.finished) return;
    this.start();
    this.close();
    this.finished = true;
    this.cleanup();
    this.output.stopReason = reason;
    this.push({ type: 'done', reason, message: this.output });
    this.stream.end();
  }

  fail(reason: 'aborted' | 'error', message: string): void {
    if (this.finished) return;
    this.close();
    this.finished = true;
    this.cleanup();
    this.output.stopReason = reason;
    this.output.errorMessage = message;
    this.push({ type: 'error', reason, error: this.output });
    this.stream.end();
  }
}

async function bounded<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export interface SessionContext {
  readonly cwd: string;
  readonly workspaceId: string;
  readonly filesystemId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
}

export interface ProcessSpec extends SpawnOptions {
  home: string;
  context: SessionContext;
  idleTimeoutMs: number;
}

export interface ProcessLease {
  process: FolderProcess;
  release(): Promise<void>;
  invalidate(): Promise<void>;
}

export interface AntigravityProcessPool {
  /** Return undefined when the host cannot verify this launch identity. */
  acquire(spec: ProcessSpec, start: (spec: ProcessSpec) => FolderProcess): Promise<ProcessLease | undefined>;
}

export interface BridgeTimeouts {
  /** Cancelled prompt settle deadline. Defaults to BridgeCancelTimeoutMs. */
  cancelMs?: number;
  /** ACP session/close deadline. Defaults to BridgeCloseTimeoutMs. */
  closeMs?: number;
}

/** Optional host runtime; standalone bridges fall back to the default Effect runtime. */
export interface BridgeHostRuntime {
  runPromise<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
}

export interface RuntimeOptions {
  summary?: boolean;
  timeouts?: BridgeTimeouts;
  hostRuntime?: BridgeHostRuntime;
  spawnProcess: AgyProcessSpawner;
  fs?: BridgeFileSystem;
  mcpHost?: BridgeMcpHost;
  cwd: string;
  config: Config;
  env: Record<string, string | undefined>;
  context?: SessionContext;
  pool?: AntigravityProcessPool;
  /** Called with the models Antigravity offers when a session opens. */
  onModels(models: Array<{ value: string; name?: string }>): void;
  /** Called after the idle timer stops this runtime. */
  onIdle?: () => void;
}

/** Per-conversation state, including its lease through tool-result handoffs. */
export class SessionState {
  private lease: Promise<ProcessLease> | undefined;
  private unlisten: (() => void) | undefined;
  private retirement: Promise<void> | undefined;
  /** Settles once a retired lease is detached and invalidated, before its background close. */
  private detachment: Promise<void> | undefined;
  private disposal: Promise<void> | undefined;
  private mcpServer: BridgeMcpServer | undefined;
  private sessionId: string | undefined;
  private configOptions: unknown[] = [];
  private toolsKey = '';
  private instructions?: string;
  private contributions?: Map<string, string>;
  private entryIndex?: Map<string, string>;
  private uncertain = false;

  // Stage only at transport handoff. A failed or interrupted prompt invalidates reuse.
  private contributionBlocks(current: Map<string, string> | undefined) {
    const changes: string[] = [];
    if (current) {
      for (const [id, text] of current) {
        if (this.contributions?.get(id) !== text) changes.push(text);
      }
      for (const id of this.contributions?.keys() ?? []) {
        if (!current.has(id)) changes.push(`Informational context cleared: ${JSON.stringify(id)}`);
      }
    }
    this.contributions = current;
    return changes.length ? [{ type: 'text' as const, text: changes.join('\n\n') }] : [];
  }

  private entryIndexBlocks(current: Map<string, string> | undefined, reset: boolean) {
    let text = '';
    if (current?.size) {
      if (reset || !this.entryIndex?.size) {
        text = `<context-entry-ids>\n${[...current.values()].join('\n')}\n</context-entry-ids>`;
      } else {
        let invalidated = false;
        for (const [id, value] of this.entryIndex) {
          // A new collision can add a display hint to a row already delivered.
          const next = current.get(id);
          if (next !== value && next?.replace(/ ~[0-9a-f]{4}$/u, '') !== value) {
            invalidated = true;
            break;
          }
        }
        if (invalidated) {
          text = `<context-entry-ids>\n${[...current.values()].join('\n')}\n</context-entry-ids>`;
        } else {
          const added: string[] = [];
          for (const [id, value] of current) {
            if (!this.entryIndex.has(id)) added.push(value);
          }
          if (added.length) {
            text = `<context-entry-ids>\n${added.join('\n')}\n</context-entry-ids>`;
          }
        }
      }
    }
    this.entryIndex = current;
    return text ? [{ type: 'text' as const, text }] : [];
  }
  /** Fingerprints of the Pi messages the live ACP session has seen. */
  private known: string[] = [];
  /** The open ACP prompt and the Pi turn it streams into; a late result never reaches a newer turn. */
  private prompt: PromptEntry | undefined;
  private turn: Turn | undefined;
  private queued: PendingCall[] = [];
  private published = new Map<string, PendingCall>();
  private disposed = false;
  /** Serializes setup phases (cancel, session open, config select, prompt start) across overlapping runs. */
  private serial: Promise<void> = Promise.resolve();
  /** The bridge-owned Antigravity home, when agy runs from it rather than configured args. */
  private home: string | undefined;
  /** Stops agy once no prompt is open for a while; a finished subagent's session never shuts down. */
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Tokens in the ACP session's context from agy's last usage_update; Pi reads totalTokens as context size. */
  private contextTokens: number | undefined;
  private contextLimit: number | undefined;

  constructor(readonly options: RuntimeOptions) {}

  /** Whether `context` carries tool results for pending calls on this runtime's open prompt. */
  acceptsToolResults(context: Context): boolean {
    if (!this.prompt || this.published.size === 0) return false;
    const { results } = extractAllToolResults(context.messages as never);
    return results.some((r) => Boolean(r.toolCallId && this.published.has(r.toolCallId)));
  }

  /**
   * Whether an incoming request sharing this Pi sessionId is an independent side
   * call (such as background compaction or an auxiliary completion) that must
   * not cancel or overwrite this runtime's live conversation.
   */
  isSideCall(context: Context, toolsKey: string): boolean {
    if (this.acceptsToolResults(context)) return false;
    const busy = this.prompt !== undefined || (this.turn !== undefined && !this.turn.finished);
    if (!busy) return false;
    const hasTools = (context.tools?.length ?? 0) > 0;
    const runtimeHasTools = this.toolsKey !== '' && this.toolsKey !== '[]';
    if (!hasTools && runtimeHasTools) return true;
    if (this.known.length > 0 && toolsKey !== this.toolsKey) {
      const first = context.messages[0] ? fingerprint(context.messages[0]) : undefined;
      if (first !== this.known[0]) return true;
    }
    return false;
  }

  private isCurrent(turn: Turn): boolean {
    return !this.disposed && !turn.finished && this.turn === turn;
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.serial.then(task, task);
    this.serial = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async run(
    model: Model<Api>,
    context: Context,
    options: BridgeOptions | undefined,
    stream: AssistantMessageEventStream,
    policyChanged = false,
    toolsKey = toolDeclarationsKey(context.tools ?? []),
  ): Promise<void> {
    const { signal, reasoning } = options ?? {};
    const turn = new Turn(stream, model, options?.poBeforeSend);
    clearTimeout(this.idleTimer);
    this.turn?.fail('error', 'Superseded by a newer Pi request');
    this.attach(turn, signal);
    const tools = context.tools ?? [];
    const instructions = systemPromptText(
      context.systemPrompt,
      this.options.summary,
      tools.some((tool) => tool.name === 'exec'),
    );
    const snapshot = options?.metadata?.poUnstablePrompt;
    const current = Array.isArray(snapshot)
      ? new Map<string, string>(snapshot.map(({ id, text }) => [id, text]))
      : undefined;
    const indexSnapshot = options?.metadata?.poEntryIndex;
    const currentEntryIndex = Array.isArray(indexSnapshot)
      ? new Map<string, string>(indexSnapshot.map(({ id, text }) => [id, text]))
      : undefined;
    const fingerprints = context.messages.map(fingerprint);
    const sessionIdAtDispatch = this.sessionId;
    let resetReason: string | undefined;
    if (policyChanged) resetReason = 'policy';
    else if (sessionIdAtDispatch) {
      if (toolsKey !== this.toolsKey) resetReason = 'tools';
      else if (this.instructions !== instructions) resetReason = 'system_prompt';
      else if (this.uncertain || (this.contributions && !current)) resetReason = 'context';
      else if (this.known.some((value, index) => value !== fingerprints[index])) resetReason = 'context';
    }
    try {
      options?.onCacheObservation?.({ systemPrompt: instructions, tools, messages: context.messages }, resetReason);
    } catch {
      warn('Cache observation failed; continuing request delivery.');
    }
    if (!this.sessionId) this.toolsKey = toolsKey;
    try {
      const { results, stopIdx } = extractAllToolResults(context.messages as never);
      const delivered =
        this.prompt && !this.prompt.ending
          ? results.filter((r) => r.toolCallId && this.published.has(r.toolCallId))
          : [];
      const steered = context.messages.slice(stopIdx + 1).some((m) => m.role === 'user');
      // A stopped tool or a message sent while it ran must not resume the open prompt: the
      // serialized path below cancels it and sends [toolResults, steer] as a fresh prompt.
      const zombie = delivered.some(abortedResult);
      if (!resetReason && delivered.length > 0 && !steered && !zombie) {
        // The prompt continues; its updates now stream into this turn.
        const entry = this.prompt!;
        const sessionId = this.sessionId!;
        entry.turn = turn;
        entry.awaitingAnswer = true;
        entry.hasAnswer = false;
        this.known = fingerprints;
        // Extraction detached these blocks from Pi history. Resume exactly one real call with the update.
        delivered[0]!.content.push(
          ...this.contributionBlocks(current),
          ...this.entryIndexBlocks(currentEntryIndex, false),
        );
        for (const result of delivered) {
          const call = this.published.get(result.toolCallId!)!;
          await this.dispatch(
            turn,
            sessionId,
            () => {
              call.resolve({ content: result.content, isError: result.isError });
              this.published.delete(call.id);
            },
            () => this.prompt === entry && !entry.ending && this.published.get(call.id) === call,
          );
          if (!this.isCurrent(turn)) return;
        }
        this.flush();
        return;
      }
      await this.serialized(async () => {
        if (!this.isCurrent(turn)) return;
        await this.endPrompt(
          zombie
            ? 'Operation aborted'
            : steered && delivered.length > 0
              ? 'Superseded by a newer user message; the tool results follow in the next prompt'
              : 'Pi continued without these tool results',
        );
        if (!this.isCurrent(turn)) return;
        let conn = await this.connection();
        if (!this.isCurrent(turn)) return;
        const reuse =
          this.sessionId !== undefined && this.sessionId === sessionIdAtDispatch && !resetReason && !this.uncertain;
        const fullPrompt = () => promptBlocks(context.messages, { history: true, instructions });
        let prompt: acp.ContentBlock[];
        let sessionId: string | undefined;
        if (reuse) {
          sessionId = this.sessionId;
          prompt = promptBlocks(context.messages.slice(this.known.length), { history: false });
        } else {
          const opened = await this.openSession(conn, tools, toolsKey, turn);
          if (!opened) return;
          ({ conn, id: sessionId } = opened);
          prompt = fullPrompt();
        }
        if (!sessionId || !this.isCurrent(turn)) return;
        if (prompt.length === 0) prompt = [{ type: 'text', text: CONTINUE_PROMPT }];
        const openAndStart = async () => {
          if (!this.isCurrent(turn)) return;
          const recovered = await this.openSession(conn, tools, toolsKey, turn);
          if (!recovered || !this.isCurrent(turn)) return;
          await this.select(recovered.conn, recovered.id, model, reasoning, turn);
          if (!this.isCurrent(turn) || this.sessionId !== recovered.id) return;
          this.instructions = instructions;
          this.known = fingerprints;
          const replay = fullPrompt();
          replay.splice(1, 0, ...this.contributionBlocks(current), ...this.entryIndexBlocks(currentEntryIndex, true));
          await this.startPrompt(recovered.conn, recovered.id, replay, turn);
        };
        try {
          await this.select(conn, sessionId, model, reasoning, turn);
        } catch (error) {
          if (!this.isCurrent(turn)) {
            debug('ignored select error for superseded turn', error);
            return;
          }
          if (!reuse || !missingSession(error, sessionId))
            throw error instanceof Error ? error : new Error(String(error));
          await openAndStart();
          return;
        }
        if (!this.isCurrent(turn) || this.sessionId !== sessionId) return;
        this.instructions = instructions;
        this.known = fingerprints;
        prompt.splice(
          reuse ? 0 : 1,
          0,
          ...this.contributionBlocks(current),
          ...this.entryIndexBlocks(currentEntryIndex, !reuse),
        );
        await this.startPrompt(conn, sessionId, prompt, turn, reuse ? () => this.serialized(openAndStart) : undefined);
      });
    } catch (error) {
      if (this.turn === turn) this.turn = undefined;
      turn.fail('error', error instanceof Error ? error.message : String(error));
    }
  }

  /** Host Stop: fail the live Pi turn now and cancel the ACP prompt, even while a Pi tool runs. */
  abortRun(): Promise<void> {
    const turn = this.turn;
    if (turn) {
      this.detach(turn);
      turn.fail('aborted', 'Operation aborted');
    }
    return this.endPrompt('Operation aborted');
  }

  /** A new host turn started: end a prompt that neither streams to Pi nor waits on a Pi tool. */
  releaseOrphan(): void {
    if (!this.turn && this.prompt && this.published.size === 0 && this.queued.length === 0)
      void this.endPrompt('Superseded by a newer Pi turn');
  }

  /** Cancel an open prompt that no Pi generation is waiting on, such as after a model switch. */
  releaseIdle(): void {
    if (!this.turn && this.prompt) void this.endPrompt('Pi switched away from Antigravity');
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    clearTimeout(this.idleTimer);
    this.turn?.fail('aborted', 'Pi session ended');
    this.turn = undefined;
    const ending = this.endPrompt('Pi session ended');
    this.closeMcp();
    return (this.disposal = ending.then(() => this.retire()));
  }

  private attach(turn: Turn, signal: AbortSignal | undefined): void {
    this.turn = turn;
    if (!signal) return;
    // Pi aborts every finished generation's signal, including a completed toolUse
    // turn. The listener is removed when the turn finishes, so only a real abort
    // of a running generation cancels the prompt.
    const onAbort = () => this.abort(turn);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    turn.cleanup = () => signal.removeEventListener('abort', onAbort);
  }

  private detach(turn: Turn): void {
    if (this.turn === turn) this.turn = undefined;
  }

  private abort(turn: Turn): void {
    if (turn.finished) return;
    this.detach(turn);
    turn.fail('aborted', 'Operation aborted');
    void this.endPrompt('Operation aborted');
  }

  private async connection(): Promise<AgyConnection> {
    // Wait only for the old lease to detach; its ACP session/close and release finish in the background.
    await this.detachment;
    if (this.disposed) throw new Error('Antigravity bridge session has ended');
    if (!this.lease) {
      const pending = this.acquire();
      this.lease = pending;
      try {
        const { process } = await pending;
        await process.connection;
        if (this.lease === pending) {
          const unlisten = process.onLost((error) => this.onProcessLost(error, pending));
          if (this.lease === pending) this.unlisten = unlisten;
          else unlisten();
        }
      } catch (error) {
        if (this.lease === pending) await this.retire(true);
        throw error instanceof Error ? error : new Error(String(error));
      }
    }
    if (!this.lease) throw new Error('Antigravity ACP connection was lost');
    return (await this.lease).process.connection;
  }

  private async acquire(): Promise<ProcessLease> {
    const { config, context, cwd, env, fs, pool } = this.options;
    if (!config.args && !fs) {
      throw new Error('Antigravity bridge requires injected filesystem capabilities');
    }
    const home = config.args ? undefined : bridgeHome(fs!, context?.homeDirectory);
    const spawn: SpawnOptions = {
      command: config.command ?? 'agy',
      args: config.args ?? bridgeArgs(home!, this.options.summary),
      cwd,
      env,
      authMethod: config.authMethod,
    };
    const start = (spec: SpawnOptions, directory: string | undefined) => {
      if (directory) {
        if (!fs) {
          throw new Error('Antigravity bridge requires injected filesystem capabilities');
        }
        try {
          prepareHome(fs, directory, spec.env, context?.homeDirectory);
          // Keep workspace .agents/mcp_config.json out of ACP discovery. Po supplies tools via HTTP.
          const workerCwd = fs.join(directory, 'worker');
          fs.mkdirSync(workerCwd, { recursive: true, mode: 0o700 });
          spec = { ...spec, cwd: workerCwd };
        } catch (error) {
          throw new Error(`Antigravity bridge could not prepare ${directory}: ${String(error)}`);
        }
      }
      return new FolderProcess(spec, directory, this.options.spawnProcess, fs);
    };
    this.home = home;
    if (!this.options.summary && home && context && pool && usesStandardBridgeProfile(config)) {
      const lease = await pool.acquire(
        { ...spawn, home, context, idleTimeoutMs: config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS },
        (spec) => start(spec, spec.home),
      );
      if (lease) return lease;
    }
    const process = start(spawn, home);
    return { process, release: () => process.close(), invalidate: async () => process.drain() };
  }

  private closeMcp(): void {
    const server = this.mcpServer;
    this.mcpServer = undefined;
    server?.close();
  }

  private startMcpServer(): Promise<BridgeMcpServer> {
    if (!this.options.mcpHost) {
      return Promise.reject(new Error('Antigravity bridge requires injected MCP HTTP and crypto capabilities'));
    }
    return this.options.mcpHost.start();
  }

  private async openSession(
    conn: AgyConnection,
    tools: Tool[],
    toolsKey: string,
    turn: Turn,
  ): Promise<{ conn: AgyConnection; id: string } | undefined> {
    const pending = this.lease;
    if (!pending) return undefined;
    const lease = await pending;
    if (!this.isCurrent(turn) || this.lease !== pending) return undefined;
    const old = this.sessionId;
    this.clearSession();
    this.closeMcp();
    if (old) {
      lease.process.detachSession(old);
      if (!(await lease.process.closeAcpSession(conn, old))) await this.retire(true);
    }
    if (!this.isCurrent(turn)) return undefined;
    if (this.lease !== pending || lease.process.draining) {
      if (this.lease === pending) await this.retire();
      return this.openSession(await this.connection(), tools, toolsKey, turn);
    }
    const mcp = this.options.summary ? undefined : await this.startMcpServer();
    if (!this.isCurrent(turn) || this.lease !== pending) {
      mcp?.close();
      return undefined;
    }
    if (lease.process.draining) {
      mcp?.close();
      await this.retire();
      return this.openSession(await this.connection(), tools, toolsKey, turn);
    }
    this.mcpServer = mcp;
    if (mcp) {
      mcp.setTools(tools);
      mcp.onCall = (call) => this.onCall(call, mcp);
    }
    const cwd = this.home ? this.options.fs!.join(this.home, 'worker') : this.options.cwd;
    const request: acp.NewSessionRequest = { cwd, mcpServers: mcp ? [mcp.descriptor()] : [] };
    let timedOut = false;
    const opening = conn.agent.request('session/new', request).then(async (response) => {
      if (!lease.process.trackSession(response.sessionId)) {
        throw new Error('Antigravity returned a duplicate ACP session ID');
      }
      if (timedOut) await lease.process.closeAcpSession(conn, response.sessionId);
      return response;
    });
    let response: acp.NewSessionResponse;
    try {
      response = await bounded(opening, 30_000, 'Antigravity session/new timed out');
    } catch (error) {
      timedOut = true;
      if (this.mcpServer === mcp) this.closeMcp();
      if (this.lease === pending) await this.retire(true);
      if ((error as { code?: unknown }).code !== -32000)
        throw error instanceof Error ? error : new Error(String(error));
      throw new Error(`Antigravity is not signed in: ${(error as Error).message}. Run \`agy\` once to sign in.`);
    }
    const id = response.sessionId;
    if (!this.isCurrent(turn) || this.lease !== pending) {
      if (this.mcpServer === mcp) this.closeMcp();
      if (!(await lease.process.closeAcpSession(conn, id))) {
        if (this.lease === pending) await this.retire(true);
        else await lease.invalidate();
      }
      return undefined;
    }
    const attached = lease.process.attachSession(id, {
      onUpdate: (params) => {
        if (this.mcpServer === mcp) this.onUpdate(params);
      },
      onPermission: (params) => (this.mcpServer === mcp ? this.onPermission(params) : deniedPermission(params)),
    });
    if (!attached) {
      await this.retire(true);
      throw new Error('Antigravity returned a duplicate or retired ACP session ID');
    }
    this.sessionId = id;
    if (mcp) mcp.conversationId = id;
    this.configOptions = (response as { configOptions?: unknown[] }).configOptions ?? [];
    this.toolsKey = toolsKey;
    this.known = [];
    this.options.onModels(selectOptions(findConfigOption(this.configOptions, 'model')));
    return { conn, id };
  }

  // Each send needs a fresh assertion. The caller owns the idempotent dispatch commit.
  private async dispatch<T>(turn: Turn, sessionId: string, send: () => T, valid = () => true): Promise<T | undefined> {
    if (!this.isCurrent(turn)) return;
    try {
      const assertCurrent = turn.beforeSend ? await turn.beforeSend() : undefined;
      // Abort synchronously detaches the turn, including during authorization.
      if (!this.isCurrent(turn)) return;
      if (this.sessionId !== sessionId || !valid()) throw new Error('Antigravity session changed before dispatch');
      if (turn.beforeSend) assertCurrent!();
    } catch (error) {
      if (this.isCurrent(turn)) {
        this.uncertain = true;
        this.detach(turn);
        turn.fail('error', error instanceof Error ? error.message : String(error));
        void this.endPrompt('Antigravity dispatch denied');
      }
      return;
    }
    return send();
  }

  private async setOption(
    conn: AgyConnection,
    sessionId: string,
    option: ConfigOption,
    fallbackId: string,
    value: string,
    turn: Turn,
  ): Promise<void> {
    const response: { configOptions?: unknown[] } | undefined = await this.dispatch(turn, sessionId, () =>
      conn.agent.request('session/set_config_option', {
        sessionId,
        configId: option.id ?? fallbackId,
        value,
      }),
    );
    if (response && this.isCurrent(turn) && this.sessionId === sessionId) {
      this.configOptions = response.configOptions ?? this.configOptions;
    }
  }

  private async select(
    conn: AgyConnection,
    sessionId: string,
    model: Model<Api>,
    reasoning: string | undefined,
    turn: Turn,
  ): Promise<void> {
    const modelOption = findConfigOption(this.configOptions, 'model') as ConfigOption | undefined;
    if (model.id !== DEFAULT_MODEL_ID) {
      if (!modelOption) {
        throw new Error(`Antigravity did not advertise model selection; cannot select ${model.id}`);
      }
      if (modelOption.currentValue !== model.id) {
        await this.setOption(conn, sessionId, modelOption, 'model', model.id, turn);
        if (!this.isCurrent(turn)) return;
      }
    }
    const thought = findConfigOption(this.configOptions, 'thought_level') as ConfigOption | undefined;
    const level = thoughtLevelFor(reasoning, thought);
    if (thought && level && thought.currentValue !== level) {
      await this.setOption(conn, sessionId, thought, 'thought_level', level, turn);
    }
  }

  private async startPrompt(
    conn: AgyConnection,
    sessionId: string,
    prompt: acp.ContentBlock[],
    turn: Turn,
    recover?: () => Promise<void>,
    continues = 0,
    awaitingAnswer = false,
  ): Promise<void> {
    const entry: PromptEntry = { settled: Promise.resolve(), turn, continues, awaitingAnswer };
    // A full live window can reject even a tiny follow-up. A new session, unlike
    // the current one, can still fit a checkpoint and the latest instruction.
    if (this.contextLimit !== undefined && (this.contextTokens ?? 0) >= this.contextLimit) {
      // Discard the session: known already includes messages agy will never receive.
      this.prompt = entry;
      this.onPromptError(entry, new Error('Antigravity prompt is too long.'));
      return;
    }
    // A superseding turn must not reuse a replay cursor advanced for an unsent prompt.
    this.uncertain = true;
    await this.dispatch(turn, sessionId, () => {
      this.uncertain = false;
      this.sendPrompt(conn, sessionId, prompt, entry, turn, recover);
    });
  }

  private sendPrompt(
    conn: AgyConnection,
    sessionId: string,
    prompt: acp.ContentBlock[],
    entry: PromptEntry,
    turn: Turn,
    recover?: () => Promise<void>,
  ): void {
    // Keep occupancy across tool handoffs in one ACP prompt, not across independent prompts.
    this.contextTokens = undefined;
    entry.settled = conn.agent.request('session/prompt', { sessionId, prompt }).then(
      async (response) => {
        const attached = this.promptTurn(entry);
        if (this.prompt !== entry || !attached || entry.ending || response.stopReason !== 'end_turn') {
          this.onStop(entry, response);
          return;
        }
        const incomplete = entry.subagent
          ? { text: SUBAGENT_PROMPT, reason: 'ended after launching a native subagent' }
          : entry.refused
            ? { text: REFUSED_PROMPT, reason: 'ended after a request for an unsupported tool' }
            : entry.awaitingAnswer && !entry.hasAnswer
              ? { text: CONTINUE_PROMPT, reason: 'ended without an answer' }
              : undefined;
        if (incomplete && !this.options.summary && entry.continues < MAX_CONTINUES) {
          this.addUsage(attached, response);
          this.prompt = undefined;
          await this.startPrompt(
            conn,
            sessionId,
            [{ type: 'text', text: incomplete.text }],
            attached,
            undefined,
            entry.continues + 1,
            true,
          );
        } else {
          const error = incomplete
            ? `Antigravity ${incomplete.reason} after ${entry.continues} recovery attempts`
            : undefined;
          this.onStop(entry, response, error);
        }
      },
      async (error) => {
        if (
          this.prompt === entry &&
          this.promptTurn(entry) === turn &&
          !entry.active &&
          !entry.ending &&
          recover &&
          missingSession(error, sessionId)
        ) {
          this.prompt = undefined;
          try {
            await recover();
          } catch (failure) {
            this.detach(turn);
            turn.fail('error', failure instanceof Error ? failure.message : String(failure));
          }
        } else this.onPromptError(entry, error);
      },
    );
    this.prompt = entry;
  }

  /** The Pi turn the open prompt streams into, while it is still attached. */
  private promptTurn(entry = this.prompt): Turn | undefined {
    return entry?.turn && entry.turn === this.turn ? entry.turn : undefined;
  }

  /** Add one ACP prompt's usage to the turn and price it at the model Antigravity ran. */
  private addUsage(turn: Turn, response: acp.PromptResponse): void {
    const usage = (response as { usage?: Record<string, number> }).usage;
    const out = turn.output.usage;
    if (this.contextLimit !== undefined) Object.assign(out, { contextWindow: this.contextLimit });
    if (!usage) {
      out.totalTokens = this.contextTokens ?? out.totalTokens;
      return;
    }
    // Neon includes thought tokens in outputTokens. Record the breakdown, never bill it twice.
    if (Number.isSafeInteger(usage.thoughtTokens) && usage.thoughtTokens >= 0)
      out.reasoning = (out.reasoning ?? 0) + usage.thoughtTokens;
    const input = usage.inputTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    const cacheRead = usage.cachedReadTokens ?? 0;
    const cacheWrite = usage.cachedWriteTokens ?? 0;
    out.input += input;
    out.output += output;
    out.cacheRead += cacheRead;
    out.cacheWrite += cacheWrite;
    // usage_update reports the context itself; PromptResponse usage can sum several model calls and continued prompts.
    const total = usage.totalTokens;
    const responseTotal =
      typeof total === 'number' && Number.isFinite(total) && total > 0
        ? total
        : input + output + cacheRead + cacheWrite;
    out.totalTokens = this.contextTokens ?? out.totalTokens + responseTotal;
    const current = (findConfigOption(this.configOptions, 'model') as ConfigOption | undefined)?.currentValue;
    const id = turn.model.id === DEFAULT_MODEL_ID && typeof current === 'string' ? current : turn.model.id;
    piAi.calculateCost({ ...turn.model, cost: costFor(this.options.config, id) }, out);
  }

  /** After the open prompt ends, stop agy and release its MCP route if nothing uses this session for a while. */
  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.prompt || this.turn) return;
      debug('agy session idle, retiring');
      void this.retire();
      this.options.onIdle?.();
    }, this.options.config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  private onStop(entry: PromptEntry, response: acp.PromptResponse, error?: string): void {
    if (this.prompt !== entry) return;
    if (this.contributions && (error || response.stopReason !== 'end_turn')) this.uncertain = true;
    if (error || response.stopReason !== 'end_turn') this.entryIndex = undefined;
    this.prompt = undefined;
    this.scheduleIdle();
    this.failPending('Antigravity ended its turn before the tool result arrived');
    const turn = this.promptTurn(entry);
    if (!turn) return;
    this.detach(turn);
    this.addUsage(turn, response);
    switch (response.stopReason) {
      case 'end_turn':
        if (error) {
          turn.fail('error', error);
          return;
        }
        turn.finish('stop');
        // Pi appends this message; the next prompt sends only what follows it.
        this.known.push(fingerprint(turn.output));
        return;
      case 'max_tokens':
      case 'max_turn_requests':
        turn.finish('length');
        this.known.push(fingerprint(turn.output));
        return;
      case 'cancelled':
        turn.fail('aborted', 'Antigravity cancelled the turn');
        return;
      case 'refusal':
        turn.fail('error', 'Antigravity refused the request');
        return;
      default:
        turn.fail('error', `Antigravity stopped with ${String(response.stopReason)}`);
    }
  }

  private onPromptError(entry: PromptEntry, error: unknown): void {
    if (this.prompt !== entry) return;
    this.prompt = undefined;
    // The session may hold a partial turn, so the next request rebuilds it.
    if (!entry.ending) void this.retire();
    this.scheduleIdle();
    this.failPending('Antigravity turn failed');
    const turn = this.promptTurn(entry);
    if (!turn) return;
    this.detach(turn);
    const detail = error instanceof Error ? error.message : String(error);
    // Only explicit prompt capacity failures should enter Po's bounded bridge recovery path.
    const overflow =
      /\b(?:context[_ ]length[_ ]exceeded|context window (?:is )?(?:full|exceeded)|prompt (?:is )?too long|input token count .*exceeds the maximum)/i.test(
        detail,
      );
    turn.fail('error', overflow ? 'Antigravity prompt is too long.' : detail);
  }

  private clearSession(): void {
    this.sessionId = undefined;
    this.instructions = undefined;
    this.contributions = undefined;
    this.entryIndex = undefined;
    this.uncertain = false;
    this.contextTokens = undefined;
    this.contextLimit = undefined;
  }
  private onProcessLost(error: Error, pending: Promise<ProcessLease>): void {
    if (this.lease !== pending) return;
    warn('agy process lost', error.message);
    this.turn?.fail('error', error.message);
    this.turn = undefined;
    this.failPending(error.message);
    void this.retire(true);
    if (!this.disposed) this.scheduleIdle();
  }

  private retire(invalidate = false): Promise<void> {
    const pending = this.lease;
    if (!pending) return this.retirement ?? Promise.resolve();
    const id = this.sessionId;
    this.lease = undefined;
    this.unlisten?.();
    this.unlisten = undefined;
    this.clearSession();
    this.known = [];
    this.prompt = undefined;
    this.closeMcp();
    const closeMs = this.options.timeouts?.closeMs ?? BridgeCloseTimeoutMs;
    const detached = pending.then(async (lease) => {
      if (id) lease.process.detachSession(id);
      // Invalidate first so no later turn borrows this generation while its session closes.
      if (invalidate) await lease.invalidate();
      return lease;
    });
    const retirement = detached
      .then(async (lease) => {
        try {
          // On a shared worker only this conversation's ACP session closes.
          const closed = id ? await lease.process.closeAcpSession(await lease.process.connection, id, closeMs) : true;
          if (!closed && !invalidate) await lease.invalidate();
        } finally {
          await lease.release();
        }
      })
      .catch((error) => warn('Antigravity release failed', error))
      .finally(() => {
        if (this.retirement === retirement) this.retirement = undefined;
      });
    const detachment = detached.then(
      () => undefined,
      () => undefined,
    );
    this.detachment = detachment;
    void detachment.then(() => {
      if (this.detachment === detachment) this.detachment = undefined;
    });
    this.retirement = retirement;
    return retirement;
  }

  /** Cancel the captured prompt and retire its generation if it does not settle. */
  private endPrompt(reason: string): Promise<void> {
    const entry = this.prompt;
    if (!entry) return Promise.resolve();
    if (this.contributions) this.uncertain = true;
    this.entryIndex = undefined;
    const pending = this.lease;
    const sessionId = this.sessionId;
    const run = this.options.hostRuntime?.runPromise.bind(this.options.hostRuntime) ?? Effect.runPromise;
    const timeout = this.options.config.cancelTimeoutMs ?? this.options.timeouts?.cancelMs ?? BridgeCancelTimeoutMs;
    entry.ending ??= (async () => {
      // session/cancel goes out before pending tool calls fail, so agy stops instead of reacting to the errors.
      const cancel =
        pending && sessionId
          ? pending
              .then(async ({ process }) => (await process.connection).agent.notify('session/cancel', { sessionId }))
              .catch((error) => warn('session/cancel failed', error))
          : Promise.resolve();
      await run(Effect.promise(() => cancel).pipe(Effect.timeoutOption(Duration.millis(CANCEL_SEND_MS))));
      this.failPending(reason);
      const settled = await run(
        Effect.promise(() => entry.settled).pipe(Effect.timeoutOption(Duration.millis(timeout))),
      );
      if (this.prompt === entry && this.lease === pending) {
        debug(Option.isNone(settled) ? 'cancel did not settle, draining agy process' : 'retiring cancelled prompt');
        this.failPending(reason);
        void this.retire(true);
        await this.detachment;
      }
    })();
    return entry.ending;
  }

  private failPending(reason: string): void {
    const calls = [...this.queued, ...this.published.values()];
    this.queued = [];
    this.published.clear();
    for (const call of calls) call.resolve({ isError: true, content: [{ type: 'text', text: reason }] });
  }

  private onCall(call: PendingCall, route: BridgeMcpServer): void {
    if (this.disposed || !this.prompt || this.prompt.ending || this.mcpServer !== route) {
      call.resolve({ isError: true, content: [{ type: 'text', text: 'No Antigravity turn is running' }] });
      return;
    }
    this.prompt.active = true;
    this.queued.push(call);
    this.flush();
  }

  /** Publish every MCP call that has arrived to the attached Pi turn, ending it with toolUse. */
  private flush(): void {
    const turn = this.promptTurn();
    if (!turn || this.queued.length === 0) return;
    if (this.contextTokens !== undefined) turn.output.usage.totalTokens = this.contextTokens;
    if (this.contextLimit !== undefined) Object.assign(turn.output.usage, { contextWindow: this.contextLimit });
    for (const call of this.queued) {
      turn.toolCall(call.id, call.name, call.arguments);
      this.published.set(call.id, call);
    }
    this.queued = [];
    this.detach(turn);
    turn.finish('toolUse');
  }

  private onUpdate(params: acp.SessionNotification): void {
    if (params.sessionId !== this.sessionId) return;
    if (this.prompt) this.prompt.active = true;
    const update = params.update;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (update.content.type !== 'text') return;
        const turn = this.promptTurn();
        if (!turn) return debug(`dropped ${update.sessionUpdate} with no Pi turn attached`);
        if (this.prompt && update.sessionUpdate === 'agent_message_chunk' && update.content.text.trim()) {
          this.prompt.hasAnswer = true;
        }
        turn.append(update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking', update.content.text);
        return;
      }
      case 'usage_update': {
        // A long agentic prompt ends many toolUse turns before PromptResponse usage arrives;
        // without this they carry no usage and Pi's context gauge and autocompact go blind.
        if (!this.prompt || this.prompt.ending || !Number.isSafeInteger(update.used) || update.used < 0) return;
        if (Number.isSafeInteger(update.size) && update.size > 0) this.contextLimit = update.size;
        if (update.used === 0) return;
        this.contextTokens = update.used;
        const turn = this.promptTurn();
        if (turn) turn.output.usage.totalTokens = update.used;
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        // Antigravity's own tools (reads run unprompted) and the MCP calls Pi runs.
        const name = (update as { name?: unknown }).name;
        if (name === 'invoke_subagent' && this.prompt) this.prompt.subagent = true;
        debug(`agy tool ${typeof name === 'string' ? name : (update.title ?? '')} ${update.status ?? ''}`);
        return;
      }
      default:
        debug(`agy update ${update.sessionUpdate}`);
    }
  }

  private onPermission(params: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
    const name = (params.toolCall as { name?: unknown }).name;
    const ours =
      !this.options.summary &&
      params.sessionId === this.sessionId &&
      (this.mcpServer?.ownsAgentTool(params.toolCall) === true ||
        (this.home !== undefined && mediaRead(params.toolCall)));
    const option = params.options.find((entry) => entry.kind === (ours ? 'allow_once' : 'reject_once'));
    if (!ours && params.sessionId === this.sessionId && this.prompt) this.prompt.refused = true;
    debug(`permission ${String(name)}: ${ours ? 'allow' : 'refuse'}`);
    return option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }
}

type BridgeOptions = SimpleStreamOptions & {
  poBeforeSend?: () => Promise<() => void>;
  onCacheObservation?: (payload: unknown, reason?: string) => void;
};

export type StreamSimpleFn = (
  model: Model<Api>,
  context: Context,
  options?: BridgeOptions,
) => AssistantMessageEventStream;

type SessionListener = (sessionId: string) => void | Promise<void>;

export interface ProviderLifecycle {
  onAbortRun?(sessionId: string, listener: SessionListener): void;
  onTurnStart?(sessionId: string, listener: SessionListener): void;
  onDisposeSession?(sessionId: string, listener: (sessionId: string) => Promise<void>): void;
}

export interface ProviderScope {
  cwdFor(sessionId: string): string | undefined;
  configFor(cwd: string, homeDirectory?: string): Config;
  env: Record<string, string | undefined>;
  resolveSessionContext?(sessionId: string, token: unknown): SessionContext | undefined;
  onDisposeSession?(sessionId: string, listener: (sessionId: string) => Promise<void>): void;
  pool?: AntigravityProcessPool;
  /** Optional host lifecycle, detected by presence. onAbortRun cancels the live prompt immediately. */
  lifecycle?: ProviderLifecycle;
  /** Optional host Effect runtime for cancel timeouts. */
  hostRuntime?: BridgeHostRuntime;
  /** Injected child-process spawner with Web Streams for Antigravity ACP. */
  spawnProcess: AgyProcessSpawner;
  /** Injected filesystem, path, and home directory capabilities. */
  fs?: BridgeFileSystem;
  /** Injected HTTP and crypto capabilities for the loopback MCP server. */
  mcp?: McpServerCapabilities;
  /** Optional cancel and close deadlines; per-folder config cancelTimeoutMs still wins. */
  timeouts?: BridgeTimeouts;
  onModels(config: Config, models: Array<{ value: string; name?: string }>, homeDirectory?: string): void;
}

export function createStreamAntigravity(scope: ProviderScope) {
  const bound = new Set<string>();
  const dispose = async (sessionId: string): Promise<void> => {
    bound.delete(sessionId);
    const primary = runtimes.get(sessionId);
    runtimes.delete(sessionId);
    const active = ephemerals.get(sessionId);
    ephemerals.delete(sessionId);
    await Promise.all([primary?.dispose(), ...Array.from(active ?? [], (runtime) => runtime.dispose())]);
  };
  const runtimes = new Map<string, SessionState>();
  const ephemerals = new Map<string, Set<SessionState>>();
  const mcpHost = scope.mcp ? createBridgeMcpHost(scope.mcp) : undefined;

  const makeRuntime = (cwd: string, admission: SessionContext | undefined, onIdle?: () => void, summary = false) => {
    const config = scope.configFor(cwd, admission?.homeDirectory);
    return new SessionState({
      summary,
      cwd,
      config,
      env: admission ? { ...admission.environment } : scope.env,
      context: admission,
      pool: scope.pool,
      timeouts: scope.timeouts,
      hostRuntime: scope.hostRuntime,
      spawnProcess: scope.spawnProcess,
      fs: scope.fs,
      mcpHost,
      onModels: (models) => scope.onModels(config, models, admission?.homeDirectory),
      onIdle,
    });
  };

  const stream: StreamSimpleFn = (model, rawContext, options) => {
    const out = newAssistantMessageEventStream();
    const context = normalizeBridgeContext(rawContext);
    const key = options?.sessionId ?? '';
    const token = (options as (SimpleStreamOptions & { poProviderSessionToken?: unknown }) | undefined)
      ?.poProviderSessionToken;
    const admission = scope.resolveSessionContext?.(key, token);
    const cwd = scope.resolveSessionContext ? admission?.cwd : scope.cwdFor(key);
    if (!cwd || options?.signal?.aborted) {
      const turn = new Turn(out, model);
      queueMicrotask(() =>
        options?.signal?.aborted
          ? turn.fail('aborted', 'Operation aborted')
          : turn.fail('error', 'Antigravity bridge has no workspace for this Pi session yet'),
      );
      return out;
    }
    scope.onDisposeSession?.(key, dispose);
    if (!bound.has(key)) {
      bound.add(key);
      const lifecycle = scope.lifecycle;
      lifecycle?.onDisposeSession?.(key, dispose);
      lifecycle?.onAbortRun?.(key, () =>
        Promise.all([
          runtimes.get(key)?.abortRun(),
          ...Array.from(ephemerals.get(key) ?? [], (runtime) => runtime.abortRun()),
        ]).then(() => undefined),
      );
      lifecycle?.onTurnStart?.(key, () => runtimes.get(key)?.releaseOrphan());
    }
    let runtime = runtimes.get(key);
    const policyChanged =
      runtime !== undefined && (runtime.options.cwd !== cwd || runtime.options.context !== admission);
    const tools = context.tools ?? [];
    const toolsKey = toolDeclarationsKey(tools);
    const summary = options?.cacheRetention === 'none' && tools.length === 0 && !runtime?.acceptsToolResults(context);
    if (runtime && policyChanged && !summary) {
      void runtime.dispose();
      runtimes.delete(key);
      runtime = undefined;
    }
    if (summary || runtime?.isSideCall(context, toolsKey)) {
      const ephemeral = makeRuntime(cwd, admission, undefined, summary);
      let active = ephemerals.get(key);
      if (!active) {
        active = new Set();
        ephemerals.set(key, active);
      }
      active.add(ephemeral);
      void out.result().finally(async () => {
        await ephemeral.dispose();
        const set = ephemerals.get(key);
        set?.delete(ephemeral);
        if (set?.size === 0) ephemerals.delete(key);
      });
      void ephemeral.run(model, context, options, out, policyChanged, toolsKey);
      return out;
    }
    if (!runtime) {
      const created = makeRuntime(cwd, admission, () => {
        if (runtimes.get(key) === created) {
          runtimes.delete(key);
          void created.dispose();
        }
      });
      runtime = created;
      runtimes.set(key, runtime);
    }
    void runtime.run(model, context, options, out, policyChanged, toolsKey);
    return out;
  };

  return Object.assign(stream, {
    releaseIdle(sessionId: string): void {
      runtimes.get(sessionId)?.releaseIdle();
    },
    dispose,
  });
}
