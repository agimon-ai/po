import { createTextLink, type ProtocolClient, type ProtocolLink as Link } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createPoProtocolClient as createProtocolClient } from '@agimon-ai/po-transport';
import { poProtocol } from '@agimon-ai/po-transport';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Model,
} from '@earendil-works/pi-ai';
import { vi } from 'vitest';

import { createHeadlessHub, type HeadlessHub } from '../../../../src/server/headlessHub';
import { createHeadlessProtocol } from '../../../../src/server/headlessProtocol';
import type { ModelGatewayHostRuntime } from '../../../../src/services/modelGatewayHost/type';
import type { HeadlessSessionHost } from '../../../../src/systems/main/types/headlessSessionHost';

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export function newHub(): HeadlessHub {
  return createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
}

/** A session host the hub can list, so a connection can hold `po.channels` for it. */
export function sessionHost(sessionId: string): HeadlessSessionHost {
  const runtime = {
    sessionId,
    laneName: 'main',
    exited: new Promise<number>(() => undefined),
    onPresentationFrame: () => () => undefined,
    readEntries: async () => ({ entries: [], leafId: null }),
    readState: async () => ({ sessionId, thinkingLevel: 'off', isStreaming: false }),
    readLifecycle: async () => ({ operation: null, paused: false, revision: 0, queue: [] }),
    listCommands: () => [],
    availableModels: async () => [],
    availableThinkingLevels: async () => [],
    getSessionStats: async () => ({}),
  } as unknown as HeadlessSessionHost['runtime'];
  return {
    runtime,
    host: undefined,
    toolSurface: {} as HeadlessSessionHost['toolSurface'],
    mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
    preparePackages: async () => {},
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: async () => undefined,
  };
}

export interface Peer {
  /** The host dialing the container over the transport under test. */
  dial(wrap?: (link: Link) => Link): Promise<{ client: ProtocolClient; drop(): void }>;
  close(): Promise<void>;
}

function linkPair(): { client: Link; server: Link; drop(): void } {
  const client = createTextLink({
    send: (text) => queueMicrotask(() => server.deliver(text)),
    close: () => server.ended('closed'),
  });
  const server = createTextLink({
    send: (text) => queueMicrotask(() => client.deliver(text)),
    close: () => client.ended('closed'),
  });
  return {
    client: client.link,
    server: server.link,
    drop: () => {
      // Both ends end without a goodbye, like a crashed socket.
      server.ended('crashed');
      client.ended('crashed');
    },
  };
}

/** Transport: in-memory text links into the container's protocol host. */
export function memoryPeer(hub: HeadlessHub): Peer {
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  return {
    async dial(wrap = (link) => link) {
      let pair = linkPair();
      const client = createProtocolClient({
        name: 'host',
        openLink: async () => {
          pair = linkPair();
          protocol.accept(pair.server);
          return wrap(pair.client);
        },
      });
      await client.connect();
      return { client, drop: () => pair.drop() };
    },
    close: () => protocol.close(),
  };
}

/** A link whose outgoing frames can be swallowed: a batch lost on the wire. */
export function lossyLink(link: Link, shouldDrop: (frameJson: string) => boolean): Link {
  return new Proxy(link, {
    get(target, key) {
      if (key === 'send')
        return (message: Uint8Array) =>
          shouldDrop(new TextDecoder().decode(message)) ? undefined : target.send(message);
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const HOST_MODEL = {
  id: 'm1',
  name: 'Model one',
  api: 'openai-responses',
  provider: 'test',
  baseUrl: 'https://user:host-password@api.test/v1?key=host-query-key',
  headers: { Authorization: 'Bearer host-secret' },
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as unknown as Model<Api>;

export const OTHER_MODEL = { ...HOST_MODEL, id: 'm2', provider: 'other', headers: undefined } as unknown as Model<Api>;

export interface HostCall {
  op: 'stream' | 'streamSimple';
  model: Model<Api>;
  context: Context;
  options: Record<string, unknown>;
  aborted: boolean;
}

/**
 * The host's model runtime. Each call streams `chunks` text deltas like a Pi provider: one partial message changed
 * in place, `done` with the final message, an `aborted` error when its signal fires.
 */
export function hostRuntime(settings: { chunks?: number; delayMs?: number } = {}) {
  const calls: HostCall[] = [];
  // `openai-codex` is the OpenAI Codex subscription sign-in: configured on the host, with no chat model in this fixture.
  const configured = new Set(['test', 'openai-codex']);
  const run = (op: HostCall['op'], model: Model<Api>, context: Context, options: Record<string, unknown> = {}) => {
    const call: HostCall = { op, model, context, options, aborted: false };
    calls.push(call);
    const stream = createAssistantMessageEventStream();
    const signal = options.signal as AbortSignal | undefined;
    const partial: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage,
      stopReason: 'pending' as never,
      timestamp: Date.now(),
    };
    void (async () => {
      stream.push({ type: 'start', partial });
      partial.content.push({ type: 'text', text: '' });
      stream.push({ type: 'text_start', contentIndex: 0, partial });
      for (let index = 0; index < (settings.chunks ?? 5); index += 1) {
        if (settings.delayMs) await tick(settings.delayMs);
        else await Promise.resolve();
        if (signal?.aborted) {
          call.aborted = true;
          stream.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted' } });
          stream.end();
          return;
        }
        const delta = `t${index},`;
        (partial.content[0] as { text: string }).text += delta;
        stream.push({ type: 'text_delta', contentIndex: 0, delta, partial });
      }
      const text = (partial.content[0] as { text: string }).text;
      stream.push({ type: 'text_end', contentIndex: 0, content: text, partial });
      stream.push({ type: 'done', reason: 'stop', message: { ...structuredClone(partial), stopReason: 'stop' } });
      stream.end();
    })();
    return stream as AssistantMessageEventStream;
  };
  const runtime: ModelGatewayHostRuntime = {
    getAllModels: () => [HOST_MODEL, OTHER_MODEL],
    getAvailable: async () => [HOST_MODEL, OTHER_MODEL].filter((model) => configured.has(model.provider)),
    getModel: (provider: string, id: string) =>
      [HOST_MODEL, OTHER_MODEL].find((model) => model.provider === provider && model.id === id),
    getProviders: () =>
      [
        { id: 'test', name: 'Test' },
        { id: 'other', name: 'Other' },
        { id: 'openai-codex', name: 'OpenAI Codex' },
      ] as never,
    hasConfiguredAuth: (provider: string) => configured.has(provider),
    isUsingSubscription: (provider: string) => provider === 'test' || provider === 'openai-codex',
    stream: ((model: Model<Api>, context: Context, options?: Record<string, unknown>) =>
      run('stream', model, context, options)) as never,
    streamSimple: ((model: Model<Api>, context: Context, options?: Record<string, unknown>) =>
      run('streamSimple', model, context, options)) as never,
  };
  return { runtime, calls, configured, settings };
}
