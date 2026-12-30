import { randomUUID } from 'node:crypto';

import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import {
  type AgentSessionRuntimeOptions,
  type HeadlessHub,
  type HeadlessHubSession,
  type HeadlessSessionHost,
} from '@agimon-ai/po-core/server';
import type { HumanActor } from '@agimon-ai/po-core/serverPlugin';
import {
  createProtocolClient,
  PoSessionContract,
  webSocketLink,
  type SessionLifecycle,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import WebSocket from 'ws';

type Frame = Record<string, unknown>;
export type { Frame };

export interface HeadlessSessionStats {
  readonly tokens: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly total: number;
  };
  readonly cost: number;
  readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number };
}

export interface HeadlessSession {
  readonly id: string;
  readonly cwd: string;
  readonly received: Frame[];
  emit(frame: Frame): void;
  setChildThreadResolver(resolve: NonNullable<HeadlessSessionHost['childThread']>): void;
  replaceEntries(entries: readonly Frame[]): void;
  setSessionStats(stats: HeadlessSessionStats): void;
  /** Reports the host's aggregate without publishing focused-session plugin channels. */
  setBackgroundWorkActive(active: boolean | null): void;
  waitForAttach(timeoutMs?: number): Promise<void>;
  waitForCommand(type: string, timeoutMs?: number): Promise<Frame>;
  /** Hold the next command until emit supplies its response. */
  deferCommand(type: string): void;
  dropClient(): void;
  connectAnotherClient(): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export interface HeadlessSessionOptions {
  id?: string;
  name?: string;
  profile?: string;
  coordinator?: boolean;
  cwd?: string;
  workspaceId: string;
  webComposition: NonNullable<HeadlessHubSession['webComposition']>;
  environment: Readonly<Record<string, string | undefined>>;
  repoRoot: string;
  hub: HeadlessHub;
  headlessUrl: () => string;
  restartHeadless: () => Promise<void>;
  createdAt?: string;
  onHost?: (id: string, host: HeadlessSessionHost) => void;
  /** Attach a minimal settingsSwitch coordinator so PoSessionSwitchContract negotiates direct mode. */
  directSettingsSwitch?: boolean;
}

type AgentRuntime = AgentSessionRuntimeOptions['runtime'];
type PendingResult = {
  command: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

async function websocketLink(url: string) {
  const socket = new WebSocket(url);
  // Link first: ws can emit the server's hello in the same tick as 'open', and Chord 1.3 refuses acks without it.
  const link = webSocketLink(socket as unknown as WebSocketLike);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return link;
}

/**
 * A deterministic session host behind the same headless HTTP and Pi WebSocket
 * boundary used by po-server. The fixture API is semantic, while the
 * browser only sees the public protocol.
 */
export async function startHeadlessSession(options: HeadlessSessionOptions): Promise<HeadlessSession> {
  const id = options.id ?? `session-${randomUUID()}`;
  const name = options.name ?? 'untitled';
  const cwd = options.cwd ?? '/workspace';
  const received: Frame[] = [];
  const listeners = new Set<(frame: Frame) => void>();
  const backgroundWorkListeners = new Set<(active: boolean | null) => void>();
  let backgroundWorkActive: boolean | null = false;
  const commandWaiters: Array<{ type: string; resolve: (frame: Frame) => void }> = [];
  const pending = new Map<string, PendingResult[]>();
  const deferredCommands = new Set<string>();
  const entries: Frame[] = [];
  let availableModels: unknown[] = [];
  let stats: Frame = {
    messageCount: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  let assistantDraft: { id?: string; text: string } | undefined;
  let commands = [
    { name: 'preset', description: 'switch the preset' },
    { name: 'mode', description: 'toggle modes' },
    { name: 'model', description: 'pick the agent model' },
    { name: 'profile', description: 'switch the profile' },
    { name: 'skill:playwriter', description: 'drive a browser' },
  ];
  let state: Frame = {
    sessionId: id,
    sessionName: name,
    model: { provider: 'unknown', id: 'unknown' },
    thinkingLevel: 'medium',
    isStreaming: false,
    messageCount: 0,
  };
  let lifecycle: SessionLifecycle = { revision: 0, operation: null, paused: false, queue: [] };
  const hostOwnedQueued = new Set<string>();
  const hostOwnedOperations = new Set<string>();
  const isHostOwner = (actor: HumanActor | undefined): actor is { readonly kind: 'host' } =>
    actor?.kind === 'host' && actor.person === undefined;
  let closed = false;
  let reconnecting = false;
  let restarting: Promise<void> | undefined;
  const reconnectFrames: Frame[] = [];
  let exitResolve!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exitResolve = resolve;
  });

  const record = (frame: Frame): void => {
    const { id: _protocolId, ...payload } = frame;
    const command = ['extension_ui_response', 'remove_queued', 'promote_queued'].includes(String(frame.type))
      ? frame
      : payload;
    received.push(command);
    for (let index = commandWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = commandWaiters[index];
      if (waiter?.type !== frame.type) continue;
      waiter.resolve(command);
      commandWaiters.splice(index, 1);
    }
  };

  const answer = (command: string, defaultValue: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const waiter: PendingResult = { command, resolve, reject };
      const waiters = pending.get(command) ?? [];
      pending.set(command, [...waiters, waiter]);
      if (deferredCommands.delete(command)) return;
      const fallbackDelay = ['get_available_models', 'get_available_thinking_levels'].includes(command) ? 1_000 : 0;
      setTimeout(() => {
        const current = pending.get(command) ?? [];
        const index = current.indexOf(waiter);
        if (index >= 0) current.splice(index, 1);
        if (current.length === 0) pending.delete(command);
        resolve(defaultValue);
      }, fallbackDelay);
    });

  const flushReconnectFrames = (): void => {
    if (!reconnecting) return;
    reconnecting = false;
    for (const frame of reconnectFrames.splice(0)) session.emit(frame);
  };

  const replaceEntries = (next: readonly Frame[]): void => {
    entries.splice(
      0,
      entries.length,
      ...next.map((entry, index) => ({ ...entry, seq: typeof entry.seq === 'number' ? entry.seq : index + 1 })),
    );
  };

  const readEntries = async (): Promise<{ entries: unknown[]; leafId: string | null }> => {
    record({ type: 'get_entries' });
    const tip = entries.at(-1);
    const leafId = typeof tip === 'object' && tip !== null && 'id' in tip && typeof tip.id === 'string' ? tip.id : null;
    const result = (await answer('get_entries', { entries, leafId })) as {
      entries: unknown[];
      leafId: string | null;
    };
    return { entries: result.entries, leafId: result.leafId };
  };

  const appendUserInput = (message: string, images: unknown[] = []): void => {
    // Transcript image lookups use the persisted sequence as the entry ID.
    const seq = entries.length + 1;
    const entry = {
      id: String(seq),
      type: 'message',
      seq,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: Date.now(),
      message: { role: 'user', content: [{ type: 'text', text: message }, ...images] },
    };
    entries.push(entry);
    for (const listener of listeners) listener({ type: 'entry_appended', entry });
  };

  const runtime = {
    sessionId: id,
    laneName: 'main',
    harnessId: id,
    session: {} as never,
    harness: {} as never,
    lane: {
      findEntries: async (query: {
        order?: 'newestFirst' | 'oldestFirst';
        limit?: number;
        cursor?: { seq: number };
        type?: string;
        customType?: string;
      }) => {
        record({ type: 'get_entries' });
        const source = entries.filter((entry): entry is Frame => typeof entry === 'object' && entry !== null);
        const cursor = query.cursor?.seq;
        const filtered = source.filter((entry) => {
          if (query.type !== undefined && entry.type !== query.type) return false;
          if (query.customType !== undefined && entry.customType !== query.customType) return false;
          if (cursor === undefined || typeof entry.seq !== 'number') return true;
          return query.order === 'oldestFirst' ? entry.seq > cursor : entry.seq < cursor;
        });
        const ordered = query.order === 'oldestFirst' ? filtered : filtered.toReversed();
        return query.limit === undefined ? ordered : ordered.slice(0, query.limit);
      },
      getTipId: async () => {
        const tip = entries.at(-1);
        return typeof tip?.id === 'string' ? tip.id : null;
      },
    } as never,
    exited,
    storageQuarantined: false,
    onPresentationFrame(listener: (frame: Frame) => void) {
      listeners.add(listener);
      // Reads from the disconnected server may still be finishing. A new
      // presentation subscriber is the first safe receiver for queued frames.
      if (reconnecting) queueMicrotask(flushReconnectFrames);
      return () => listeners.delete(listener);
    },
    onEvent: () => () => undefined,
    stop() {
      if (closed) return;
      closed = true;
      exitResolve(0);
    },
    readLifecycle: async () => lifecycle,
    ownsQueued: async (actor: HumanActor, itemId: string) =>
      Boolean(itemId) &&
      isHostOwner(actor) &&
      hostOwnedQueued.has(itemId) &&
      lifecycle.queue.some(({ id }) => id === itemId),
    ownsOperation: async (actor: HumanActor, operationId: string) =>
      Boolean(operationId) &&
      isHostOwner(actor) &&
      hostOwnedOperations.has(operationId) &&
      lifecycle.operation?.id === operationId,
    enqueueAutomatic: async (message: string, images?: unknown[], actor?: HumanActor) => {
      record({ type: 'enqueue_automatic', message, ...(images === undefined ? {} : { images }) });
      await answer('enqueue_automatic', undefined);
      const id = `queue-${randomUUID()}`;
      if (isHostOwner(actor)) hostOwnedQueued.add(id);
      lifecycle = {
        ...lifecycle,
        revision: lifecycle.revision + 1,
        queue: [
          ...lifecycle.queue,
          {
            id,
            text: message,
            delivery: 'followUp',
            scheduling: 'automatic',
            disposition: 'pending',
            ...(images === undefined ? {} : { images: images as never }),
          },
        ],
      };
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      return { id };
    },
    removeQueued: async (itemId: string) => {
      record({ type: 'remove_queued', id: itemId });
      const outcome = await answer('remove_queued', 'removed');
      if (outcome !== 'removed') return outcome;
      hostOwnedQueued.delete(itemId);
      lifecycle = {
        ...lifecycle,
        revision: lifecycle.revision + 1,
        queue: lifecycle.queue.filter(({ id }) => id !== itemId),
      };
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      return 'removed';
    },
    promoteQueued: async (itemId: string, operationId?: string) => {
      record({ type: 'promote_queued', id: itemId, ...(operationId === undefined ? {} : { operationId }) });
      const outcome = await answer('promote_queued', 'promoted');
      if (outcome !== 'promoted') return outcome;
      if (lifecycle.operation?.id !== operationId) return 'target_changed';
      const selected = lifecycle.queue.find(({ id }) => id === itemId);
      if (selected === undefined) return 'not_found';
      if (selected.disposition !== 'pending') return 'in_flight';
      appendUserInput(selected.text, selected.images === undefined ? [] : [...selected.images]);
      const promotedByHost = hostOwnedQueued.delete(itemId);
      const nextOperationId = `turn-${randomUUID()}`;
      hostOwnedOperations.clear();
      if (promotedByHost) hostOwnedOperations.add(nextOperationId);
      lifecycle = {
        ...lifecycle,
        revision: lifecycle.revision + 1,
        operation: { id: nextOperationId, kind: 'run', status: 'open' },
        paused: true,
        queue: lifecycle.queue.filter(({ id }) => id !== itemId),
      };
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      return 'promoted';
    },
    resumeQueue: async () => {
      record({ type: 'resume_queue' });
      await answer('resume_queue', undefined);
      lifecycle = { ...lifecycle, revision: lifecycle.revision + 1, paused: false };
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
    },
    readState: async () => {
      record({ type: 'get_state' });
      const result = (await answer('get_state', state)) as Frame;
      return result;
    },
    readEntries,
    // Transcript pages scan durable records; each fixture frame is one `po.entry` keyed by its seq.
    scanEntries: async (
      query: { order?: 'ascending' | 'descending'; minEntryId?: number; maxEntryId?: number },
      limit: number,
      cursor?: string,
    ) => {
      record({ type: 'get_entries' });
      const records = entries
        .filter((entry): entry is Frame => typeof entry === 'object' && entry !== null && typeof entry.seq === 'number')
        .map((entry) => ({ id: entry.seq as number, kind: 'po.entry', data: entry }))
        .filter(
          ({ id }) =>
            (query.minEntryId === undefined || id >= query.minEntryId) &&
            (query.maxEntryId === undefined || id <= query.maxEntryId),
        );
      const ordered = query.order === 'descending' ? records.toReversed() : records;
      const parsed = cursor === undefined ? 0 : Number(cursor);
      const start = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      const end = start + limit;
      const items = ordered.slice(start, end);
      return end < ordered.length ? { items, next: String(end) } : { items };
    },
    readIdentities: async () => undefined,
    listCommands: () => {
      record({ type: 'get_commands' });
      void answer('get_commands', { commands }).then((value) => {
        const response = value as { commands?: typeof commands };
        commands = response.commands ?? commands;
      });
      return commands;
    },
    dispatchCommand: async (message: string) => {
      record({ type: 'prompt', message });
      await answer('prompt', undefined);
      return true;
    },
    setModel: async (model: { provider: string; id: string }) => {
      record({ type: 'set_model', provider: model.provider, modelId: model.id });
      await answer('set_model', undefined);
    },
    availableModels: async () => {
      record({ type: 'get_available_models' });
      const response = (await answer('get_available_models', { models: availableModels })) as { models?: unknown[] };
      return response.models ?? [];
    },
    setThinkingLevel: async (level: string) => {
      record({ type: 'set_thinking_level', level });
      await answer('set_thinking_level', undefined);
    },
    availableThinkingLevels: async () => {
      record({ type: 'get_available_thinking_levels' });
      const response = (await answer('get_available_thinking_levels', { levels: [] })) as { levels?: unknown[] };
      return response.levels ?? [];
    },
    setSteeringMode: async () => undefined,
    setFollowUpMode: async () => undefined,
    navigateTree: async (targetId: string | null) => {
      const target =
        targetId === null
          ? undefined
          : entries.find((entry) => entry.id === targetId || String(entry.seq) === targetId);
      record({ type: 'navigate_tree', entryId: typeof target?.id === 'string' ? target.id : targetId });
      const response = (await answer('navigate_tree', { cancelled: false, entries: [] })) as
        | { cancelled?: boolean; editorText?: string; entries?: unknown[] }
        | undefined;
      return {
        cancelled: response?.cancelled ?? false,
        entries: response?.entries ?? [],
        ...(response?.editorText === undefined ? {} : { editorText: response.editorText }),
      };
    },
    clearQueue: async () => {
      record({ type: 'clear_queue' });
      await answer('clear_queue', { steering: [], followUp: [] });
      lifecycle = {
        ...lifecycle,
        revision: lifecycle.revision + 1,
        queue: lifecycle.queue.filter((entry) => entry.disposition === 'handoff'),
      };
      for (const id of hostOwnedQueued) {
        if (!lifecycle.queue.some((entry) => entry.id === id)) hostOwnedQueued.delete(id);
      }
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      return { steering: [], followUp: [] };
    },
    setName: async (next: string) => {
      record({ type: 'set_session_name', name: next });
      await answer('set_session_name', undefined);
    },
    getSessionStats: async () => {
      record({ type: 'get_session_stats' });
      return (await answer('get_session_stats', stats)) as Frame;
    },
    replaceTools: async () => undefined,
    replaceResources: async () => undefined,
    readResources: async () => ({}) as never,
    appendCustomEntry: async () => '',
    recordUsage: async () => '',
    lookupPromptReceipt: async () => undefined,
    submitPrompt: async (
      message: string,
      images?: unknown[],
      streamingBehavior?: 'steer' | 'followUp',
      ...rest: unknown[]
    ) => {
      record({
        type: 'prompt',
        message,
        ...(images === undefined ? {} : { images }),
        ...(streamingBehavior === undefined ? {} : { streamingBehavior }),
      });
      await answer('prompt', undefined);
      appendUserInput(message, images);
      const ordinary = rest[5] as { clientRequestId: string } | undefined;
      return {
        settled: Promise.resolve(),
        ordinaryReceipt: ordinary && {
          intent: 'ordinary_prompt',
          status: 'admitted',
          clientRequestId: ordinary.clientRequestId,
          receiptId: randomUUID(),
        },
      };
    },
    submitUserPrompt: async (
      message: string,
      images?: unknown[],
      _submissionMode?: 'reject' | 'steer',
      actor?: HumanActor,
    ) => {
      record({ type: 'steer', message, ...(images === undefined ? {} : { images }) });
      await answer('steer', undefined);
      appendUserInput(message, images);
      const operationId = `turn-${randomUUID()}`;
      hostOwnedOperations.clear();
      if (isHostOwner(actor)) hostOwnedOperations.add(operationId);
      lifecycle = {
        ...lifecycle,
        revision: lifecycle.revision + 1,
        operation: { id: operationId, kind: 'run', status: 'open' },
        paused: true,
      };
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      return { settled: Promise.resolve() };
    },
    prompt: async (message: string, images?: unknown[]) => {
      record({ type: 'prompt', message, ...(images === undefined ? {} : { images }) });
      await answer('prompt', undefined);
    },
    steer: async (message: string, images?: unknown[]) => {
      record({ type: 'steer', message, ...(images === undefined ? {} : { images }) });
      await answer('steer', undefined);
    },
    followUp: async (message: string, images?: unknown[]) => {
      record({ type: 'follow_up', message, ...(images === undefined ? {} : { images }) });
      await answer('follow_up', undefined);
    },
    abort: async (operationId?: string) => {
      record({ type: 'abort', ...(operationId === undefined ? {} : { operationId }) });
      await answer('abort', undefined);
      lifecycle = {
        ...lifecycle,
        revision: lifecycle.revision + 1,
        paused: true,
        operation: lifecycle.operation === null ? null : { ...lifecycle.operation, status: 'aborting' },
      };
      for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
    },
    compact: async () => {
      record({ type: 'compact' });
      await answer('compact', undefined);
    },
    resume: async () => undefined,
    dispose: async () => {
      if (closed) return;
      closed = true;
      exitResolve(0);
    },
    ...(options.directSettingsSwitch
      ? {
          settingsSwitch: {
            request: async () => {
              throw new Error('The Playwright headless fixture does not run direct settings switches.');
            },
            outcome: () => undefined,
            revisions: () => ({}),
            retry: async () => {
              throw new Error('The Playwright headless fixture does not retry direct settings switches.');
            },
            isApplying: () => false,
            cancel: () => undefined,
            current: () => undefined,
            subscribe: () => () => undefined,
          } satisfies NonNullable<AgentRuntime['settingsSwitch']>,
        }
      : {}),
  } as unknown as AgentRuntime;

  const activities = new Set<PoHeadlessActivity>();
  const activityStops = new Map<PoHeadlessActivity, () => void | Promise<void>>();
  let activatePackages: (() => Promise<void>) | undefined;
  let activation: Promise<void> | undefined;
  const selection = {
    preset: 'copilot',
    activeLayers: ['team', 'task', 'llm', 'source-control'],
    domains: [],
    state: {},
  } as const;
  const executionContext: PoHeadlessExecutionContext = {
    cwd,
    repoRoot: options.repoRoot,
    sessionId: id,
    environment: options.environment,
    selection,
    client: {
      notify: () => undefined,
      request: async () => {
        throw new Error('The Playwright headless fixture does not answer package prompts.');
      },
      setStatus: () => undefined,
    },
    session: {
      entries: async (query) => {
        let entries = (await runtime.readEntries()).entries;
        if (query?.type) entries = entries.filter((entry) => entry.type === query.type);
        if (query?.customType) {
          entries = entries.filter((entry) => entry.type === 'custom' && entry.customType === query.customType);
        }
        const newestFirst = entries.toReversed();
        return (query?.limit === undefined ? newestFirst : newestFirst.slice(0, query.limit)) as unknown as Record<
          string,
          unknown
        >[];
      },
      async *entriesNewestFirst(query) {
        yield* await executionContext.session.entries(query);
      },
      appendCustomEntry: async (type, data) => {
        await runtime.appendCustomEntry(type, data);
      },
      prompt: async (text, delivery) => {
        if (delivery === 'steer') await runtime.steer(text);
        else if (delivery === 'followUp') await runtime.followUp(text);
        else await runtime.prompt(text);
      },
      admitPrompt: async (text, delivery) => {
        // followUp stays enqueue-only, mirroring headlessSessionHost: voiceServer/index.ts:120 asks
        // for 'followUp' while idle whenever a capture is queued.
        if (delivery === 'followUp') {
          await runtime.followUp(text);
          return;
        }
        if (delivery === 'interrupt') {
          await runtime.submitUserPrompt(text);
          return;
        }
        await runtime.submitPrompt(text, undefined, delivery === 'steer' ? 'steer' : undefined);
      },
      abort: () => runtime.abort(),
      compact: (instructions) => runtime.compact(instructions),
      activity: async () => ({ hasPendingMessages: false, isIdle: true }),
    },
    shutdown: () => runtime.stop(),
  };
  const registration = { dispose: () => undefined };
  const headlessHost: PoHeadlessHostService = {
    // Every package shares this one stub; ownership tracking is not exercised by the cockpit.
    forOwner: () => headlessHost,
    context: executionContext,
    readSkill: () => undefined,
    listSkills: () => [],
    changeSelection: async () => undefined,
    assertActive: () => undefined,
    allowsToolCapability: () => true,
    isSourceActive: () => true,
    registerInitialSelectionResolver: () => () => undefined,
    subscribeSelection: () => () => undefined,
    inspectCapabilities: () => ({ revision: 0, ready: true, capabilities: [] }),
    registerToolRestriction: () => registration,
    registerTool: () => registration,
    registerResource: () => registration,
    registerCommand: () => registration,
    registerHook: () => registration,
    registerActivity(activity: PoHeadlessActivity) {
      activities.add(activity);
      return { dispose: () => activities.delete(activity) };
    },
  } as Omit<PoHeadlessHostService, 'forOwner'> as PoHeadlessHostService;
  const host: HeadlessSessionHost = {
    runtime,
    host: undefined,
    toolSurface: {
      readSurface: () => ({ revision: 1, tools: [], skills: [] }),
      invokeTool: async () => {
        throw new Error('The cockpit test session has no external tools.');
      },
      readSkill: () => {
        throw new Error('The cockpit test session has no external skills.');
      },
    },
    mcpSurface: {
      readSurface: () => ({ revision: 1, tools: [], skills: [] }),
      invokeTool: async () => {
        throw new Error('The cockpit test session has no remote MCP tools.');
      },
      readSkill: () => {
        throw new Error('The cockpit test session has no remote MCP skills.');
      },
    },
    preparePackages: async (scope) => {
      await scope.bind(PoHeadlessHost, headlessHost);
    },
    activatePackages: async () => {
      activatePackages = async () => {
        for (const activity of activities) activityStops.set(activity, await activity.start(executionContext));
      };
    },
    canDispatch: () => true,
    onPresentationFrame: runtime.onPresentationFrame,
    onBackgroundWork(listener) {
      backgroundWorkListeners.add(listener);
      listener(backgroundWorkActive);
      return () => backgroundWorkListeners.delete(listener);
    },
    respondToExtensionUi(frame) {
      record({ ...frame, type: 'extension_ui_response' });
      return true;
    },
    dispose: async () => {
      for (const stop of [...activityStops.values()].reverse()) await stop();
      activityStops.clear();
      backgroundWorkListeners.clear();
      await runtime.dispose();
    },
  };
  options.onHost?.(id, host);
  options.hub.register({
    id,
    workspaceId: options.workspaceId,
    environment: options.environment,
    webComposition: options.webComposition,
    name,
    ...(options.profile ? { profile: { name: options.profile } } : {}),
    ...(options.coordinator ? { sessionProvenance: COORDINATOR_SESSION_PROVENANCE } : {}),
    cwd,
    createdAt: options.createdAt ?? new Date().toISOString(),
    host,
  });

  const injectResponse = (frame: Frame): void => {
    const command = typeof frame.command === 'string' ? frame.command : undefined;
    if (command === undefined) return;
    const waiters = pending.get(command) ?? [];
    pending.delete(command);
    for (const waiter of waiters) {
      if (frame.success === false)
        waiter.reject(new Error(typeof frame.error === 'string' ? frame.error : 'The command failed.'));
      else waiter.resolve(frame.data);
    }
  };

  const session: HeadlessSession = {
    id,
    cwd,
    received,
    emit(frame) {
      if (reconnecting) {
        reconnectFrames.push(frame);
        return;
      }
      if (frame.type === 'response') {
        let confirmedSessionName: string | undefined;
        if (frame.command === 'get_state' && frame.success === true && typeof frame.data === 'object') {
          state = frame.data as Frame;
          if (typeof state.sessionName === 'string') confirmedSessionName = state.sessionName;
        }
        if (frame.command === 'get_entries' && frame.success === true && typeof frame.data === 'object') {
          const data = frame.data as Frame;
          if (Array.isArray(data.entries))
            replaceEntries(data.entries.filter((entry): entry is Frame => typeof entry === 'object' && entry !== null));
        }
        if (frame.command === 'get_commands' && frame.success === true && typeof frame.data === 'object') {
          const data = frame.data as Frame;
          if (Array.isArray(data.commands)) commands = data.commands as typeof commands;
        }
        injectResponse(frame);
        for (const listener of listeners) listener(frame);
        if (confirmedSessionName !== undefined)
          queueMicrotask(() => {
            for (const listener of listeners) listener({ type: 'session_info_changed', name: confirmedSessionName });
          });
        return;
      }
      if (frame.type === 'lifecycle_update' && typeof frame.lifecycle === 'object' && frame.lifecycle !== null) {
        lifecycle = frame.lifecycle as SessionLifecycle;
        hostOwnedQueued.clear();
        for (const item of lifecycle.queue) {
          if (typeof item.id === 'string' && item.id) hostOwnedQueued.add(item.id);
        }
        hostOwnedOperations.clear();
        if (typeof lifecycle.operation?.id === 'string' && lifecycle.operation.id)
          hostOwnedOperations.add(lifecycle.operation.id);
      }
      const assistantEvent =
        typeof frame.assistantMessageEvent === 'object' && frame.assistantMessageEvent !== null
          ? (frame.assistantMessageEvent as Frame)
          : undefined;
      if (frame.type === 'message_update' && assistantEvent !== undefined) {
        const aggregate =
          typeof frame.message === 'object' && frame.message !== null
            ? (frame.message as Frame)
            : typeof assistantEvent.partial === 'object' && assistantEvent.partial !== null
              ? (assistantEvent.partial as Frame)
              : undefined;
        if (assistantDraft === undefined) {
          assistantDraft = {
            ...(aggregate === undefined
              ? { id: `assistant-${randomUUID()}` }
              : typeof aggregate.id === 'string'
                ? { id: aggregate.id }
                : {}),
            text: '',
          };
          // Only bare-delta fixtures need a synthetic start. Aggregate fixtures must exercise the missing-start path.
          if (aggregate === undefined)
            for (const listener of listeners)
              listener({ type: 'message_start', message: { id: assistantDraft.id, role: 'assistant', content: [] } });
        }
        if (aggregate && Array.isArray(aggregate.content))
          assistantDraft.text = aggregate.content
            .filter((block): block is Frame => typeof block === 'object' && block !== null)
            .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
            .join('');
        else if (assistantEvent.type === 'text_delta' && typeof assistantEvent.delta === 'string')
          assistantDraft.text += assistantEvent.delta;
        const message = aggregate ?? {
          ...(assistantDraft.id === undefined ? {} : { id: assistantDraft.id }),
          role: 'assistant',
          content: [{ type: 'text', text: assistantDraft.text }],
        };
        for (const listener of listeners)
          listener({
            ...frame,
            assistantMessageEvent: { ...assistantEvent, contentIndex: assistantEvent.contentIndex ?? 0 },
            message,
          });
        return;
      }
      // Explicit provider completion supersedes the synthetic delta-only completion and survives journal reload.
      if (frame.type === 'message_end' && typeof frame.message === 'object' && frame.message !== null) {
        const message = frame.message as Frame;
        if (message.role === 'assistant') {
          const entryId =
            typeof frame.entryId === 'string'
              ? frame.entryId
              : typeof message.id === 'string'
                ? message.id
                : (assistantDraft?.id ?? `assistant-${randomUUID()}`);
          const index = entries.findIndex((entry) => entry.id === entryId);
          const entry = {
            ...entries[index],
            id: entryId,
            seq: index < 0 ? entries.length + 1 : entries[index]!.seq,
            parentId: index < 0 ? (entries.at(-1)?.id ?? null) : (entries[index]!.parentId ?? null),
            timestamp:
              typeof message.timestamp === 'number' ? message.timestamp : (entries[index]?.timestamp ?? Date.now()),
            type: 'message',
            message,
          };
          if (index < 0) entries.push(entry);
          else entries[index] = entry;
          assistantDraft = undefined;
        }
      }
      if (frame.type === 'agent_start') {
        const operationId = `turn-${randomUUID()}`;
        hostOwnedOperations.clear();
        hostOwnedOperations.add(operationId);
        lifecycle = {
          ...lifecycle,
          revision: lifecycle.revision + 1,
          operation: { id: operationId, kind: 'run', status: 'open' },
        };
        for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      }
      if (frame.type === 'agent_settled') {
        hostOwnedOperations.clear();
        lifecycle = { ...lifecycle, revision: lifecycle.revision + 1, operation: null };
        for (const listener of listeners) listener({ type: 'lifecycle_update', lifecycle });
      }
      if (frame.type === 'agent_settled' && assistantDraft !== undefined) {
        const draft = assistantDraft;
        assistantDraft = undefined;
        const message = {
          ...(draft.id === undefined ? {} : { id: draft.id }),
          role: 'assistant',
          content: [{ type: 'text', text: draft.text }],
        };
        if (!entries.some((entry) => JSON.stringify(entry).includes(draft.text)))
          entries.push({
            id: draft.id ?? `assistant-${randomUUID()}`,
            seq: entries.length + 1,
            type: 'message',
            message,
          });
        for (const listener of listeners) listener({ type: 'message_end', message });
      }
      for (const listener of listeners) listener(frame);
    },
    replaceEntries,
    setChildThreadResolver(resolve) {
      host.childThread = resolve;
    },
    setBackgroundWorkActive(active) {
      backgroundWorkActive = active;
      for (const listener of backgroundWorkListeners) listener(active);
    },
    deferCommand(type) {
      deferredCommands.add(type);
    },
    setSessionStats(next) {
      const input = next.tokens.input ?? 0;
      const output = next.tokens.output ?? 0;
      const cacheRead = next.tokens.cacheRead ?? 0;
      const cacheWrite = next.tokens.cacheWrite ?? 0;
      stats = {
        messageCount: state.messageCount ?? 0,
        usage: {
          input,
          output,
          cacheRead,
          cacheWrite,
          totalTokens: next.tokens.total,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: next.cost },
        },
      };
      const contextUsage = next.contextUsage;
      if (contextUsage === undefined) {
        availableModels = [];
        return;
      }
      const model = { provider: 'fixture', id: 'fixture', contextWindow: contextUsage.contextWindow };
      state = { ...state, model };
      availableModels = [model];
      stats.contextUsage = {
        ...contextUsage,
        percent: Math.round((contextUsage.tokens / contextUsage.contextWindow) * 100),
      };
    },
    waitForAttach: async (timeoutMs = 5000) => {
      if (timeoutMs <= 0) throw new Error('Timed out waiting for the cockpit to attach.');
      activation ??= activatePackages?.() ?? Promise.resolve();
      await activation;
      await session.waitForCommand('get_state', timeoutMs);
    },
    waitForCommand(type, timeoutMs = 5000) {
      const seen = received.find((frame) => frame.type === type);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for a '${type}' command.`)), timeoutMs);
        commandWaiters.push({
          type,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
    dropClient() {
      reconnecting = true;
      // The closing server can leave its presentation subscriber registered until
      // disposal completes. It must not consume frames queued for the replacement.
      listeners.clear();
      restarting ??= options.restartHeadless().finally(() => {
        restarting = undefined;
      });
    },
    async connectAnotherClient() {
      const client = createProtocolClient({
        openLink: () =>
          websocketLink(`${options.headlessUrl().replace('http:', 'ws:')}/api/ws?token=e2e-headless-token`),
      });
      await client.connect();
      const binding = await client.get(PoSessionContract, { sessionId: id });
      return async () => {
        binding.release();
        client.dispose();
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      await restarting;
      await options.hub.closeSession(id);
      exitResolve(0);
    },
  };
  return session;
}
