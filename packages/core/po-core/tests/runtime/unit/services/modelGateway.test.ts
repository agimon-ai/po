import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProtocolLink } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { applyJsonPatch, CODEX_PROVIDER_ID, diffJson } from '@agimon-ai/po-provider';
import { createModelGatewayDecoder, createModelGatewayEncoder } from '@agimon-ai/po-provider/wire';
import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Model } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MODEL_GATEWAY_FRAME_TYPE, MODEL_GATEWAY_SERVICE } from '../../../../src/constants/modelGateway';
import { isPoSessionSetupError } from '../../../../src/dataTypes/headlessErrors';
import { ModelGatewayError } from '../../../../src/dataTypes/ModelGatewayError';
import type { ModelGatewayDefaultModel } from '../../../../src/schemas/modelGateway';
import type { PoModelSettings } from '../../../../src/schemas/platform';
import { PoChannelsContract } from '../../../../src/schemas/protocolChannelsContract';
import { PoHubContract } from '../../../../src/schemas/protocolHubContract';
import { createModelGatewayContainer } from '../../../../src/services/modelGatewayContainer';
import { jsonChunks } from '../../../../src/services/modelGatewayContainer/chunks';
import {
  createModelGatewayExecutor,
  createModelGatewayUpstreamLimit,
} from '../../../../src/services/modelGatewayExecutor';
import { runModelGateway } from '../../../../src/services/modelGatewayHost';
import { requestDecoder } from '../../../../src/services/modelGatewayHost/requestDecoder';
import type { ModelGatewayCaps, ModelGatewayHostRuntime } from '../../../../src/services/modelGatewayHost/type';
import {
  HOST_MODEL,
  hostRuntime,
  lossyLink,
  memoryPeer,
  newHub,
  sessionHost,
  tick,
  type Peer,
} from './modelGatewaySupport';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const context = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] } as never;
const FAST_CAPS: Partial<ModelGatewayCaps> = { pushTimeoutMs: 200, batchEvents: 3 };

async function collect(stream: AssistantMessageEventStream) {
  const events: AssistantMessageEvent[] = [];
  const partials: string[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === 'text_delta') partials.push((event.partial.content[0] as { text: string }).text);
  }
  const message = await stream.result();
  const deltas = events.flatMap((event) => (event.type === 'text_delta' ? [event.delta] : []));
  return { events, deltas, partials, message };
}

type Transport = (hub: ReturnType<typeof newHub>) => Peer | Promise<Peer>;

async function scenario(
  transport: Transport,
  settings: {
    chunks?: number;
    delayMs?: number;
    caps?: Partial<ModelGatewayCaps>;
    wrap?: (link: ProtocolLink) => ProtocolLink;
    wrapInvoke?: (invoke: (call: never) => Promise<unknown>) => (call: never) => Promise<unknown>;
    defaultModel?: () => ModelGatewayDefaultModel | undefined;
    runtime?: Partial<ModelGatewayHostRuntime>;
  } = {},
) {
  const hub = newHub();
  const container = createModelGatewayContainer({ hub, catalogTimeoutMs: 2_000 });
  hub.register({ id: 's1', name: 'One', cwd: '/w', createdAt: 'now', host: sessionHost('s1') });
  const peer = await transport(hub);
  cleanups.push(
    () => peer.close(),
    () => hub.close(),
    () => container.dispose(),
  );
  const { client, drop } = await peer.dial(settings.wrap);
  cleanups.push(() => client.dispose());
  const hubRef = client.hold(PoHubContract, {});
  await hubRef.ready;
  const channels = await client.get(PoChannelsContract, { sessionId: 's1' });
  const host = hostRuntime({ chunks: settings.chunks ?? 12, delayMs: settings.delayMs ?? 0 });
  const controller = new AbortController();
  const notices: string[] = [];
  const invoke = hubRef.invoke.bind(hubRef) as (call: never) => Promise<unknown>;
  const runner = runModelGateway({
    hub: {
      invoke: (settings.wrapInvoke?.(invoke) ?? invoke) as never,
      onStatus: (listener) => hubRef.onStatus(listener),
      get status() {
        return hubRef.status;
      },
    },
    channels,
    modelRuntime: { ...host.runtime, ...settings.runtime },
    ...(settings.defaultModel === undefined ? {} : { defaultModel: settings.defaultModel }),
    caps: { ...FAST_CAPS, ...settings.caps },
    signal: controller.signal,
    onNotice: (message) => notices.push(message),
  });
  cleanups.push(() => controller.abort());
  await runner.attached;
  await container.ready();
  const model = container.modelRuntime.getModel('test', 'm1')!;
  return { hub, container, client, drop, hubRef, channels, host, runner, notices, model, controller };
}

describe.each<[string, Transport]>([['an in-memory link', (hub) => memoryPeer(hub)]])(
  'the model gateway over %s',
  (_name, transport) => {
    it('streams a call end to end, in order, with the partial message rebuilt on the container', async () => {
      const t = await scenario(transport);
      const result = await collect(
        t.container.modelRuntime.streamSimple(t.model, context, { sessionId: 's1', maxTokens: 50 }),
      );
      const expected = Array.from({ length: 12 }, (_, index) => `t${index},`);
      expect(result.deltas).toEqual(expected);
      expect(result.partials.at(-1)).toBe(expected.join(''));
      expect(result.events.map((event) => event.type)).toEqual([
        'start',
        'text_start',
        ...expected.map(() => 'text_delta'),
        'text_end',
        'done',
      ]);
      expect(result.message).toMatchObject({
        stopReason: 'stop',
        content: [{ type: 'text', text: expected.join('') }],
      });
      expect(t.host.calls[0]).toMatchObject({ op: 'streamSimple' });
      await vi.waitFor(() => expect(t.container.pending()).toEqual([]));
      await vi.waitFor(() => expect(t.runner.running()).toEqual([]));
      // complete() streams too and keeps the result.
      const message = await t.container.modelRuntime.complete(t.model, context);
      expect(message.content).toEqual([{ type: 'text', text: expected.join('') }]);
      expect(t.host.calls[1]).toMatchObject({ op: 'stream' });
    });

    it('resends from the acknowledgement after a push lost on the wire and a reply that never came back', async () => {
      let pushFrames = 0;
      let pushReplies = 0;
      const t = await scenario(transport, {
        chunks: 15,
        wrap: (link) =>
          lossyLink(
            link,
            (json) =>
              json.includes(`"service":"${MODEL_GATEWAY_SERVICE}"`) &&
              json.includes('"method":"push"') &&
              ++pushFrames === 2,
          ),
        wrapInvoke: (invoke) => async (call) => {
          const result = await invoke(call);
          // The container applied this batch, but the host never hears so.
          if ((call as { method: string }).method === 'push' && ++pushReplies === 3) throw new Error('reply lost');
          return result;
        },
      });
      const result = await collect(t.container.modelRuntime.streamSimple(t.model, context));
      expect(result.deltas).toEqual(Array.from({ length: 15 }, (_, index) => `t${index},`));
      expect(result.partials.at(-1)).toBe(result.deltas.join(''));
      expect(result.message.stopReason).toBe('stop');
      expect(pushFrames).toBeGreaterThan(2);
      expect(t.client.connected).toBe(true);
    });

    it('cancels the host call when the container caller aborts', async () => {
      const t = await scenario(transport, { chunks: 1000, delayMs: 5 });
      const abort = new AbortController();
      const stream = t.container.modelRuntime.streamSimple(t.model, context, { signal: abort.signal });
      await vi.waitFor(() => expect(t.host.calls).toHaveLength(1));
      await tick(40);
      abort.abort();
      const result = await collect(stream);
      expect(result.events.at(-1)).toMatchObject({ type: 'error', reason: 'aborted' });
      expect(result.message).toMatchObject({ stopReason: 'aborted' });
      await vi.waitFor(() => expect(t.host.calls[0]!.aborted).toBe(true));
      await vi.waitFor(() => expect(t.runner.running()).toEqual([]));
      expect(t.container.pending()).toEqual([]);
      // complete() resolves an aborted call like Pi does; only gateway failures throw.
      const already = new AbortController();
      already.abort();
      await expect(
        t.container.modelRuntime.complete(t.model, context, { signal: already.signal }),
      ).resolves.toMatchObject({
        stopReason: 'aborted',
      });
    });

    it('makes a host cancel throw in the container', async () => {
      const t = await scenario(transport, { chunks: 1000, delayMs: 5 });
      const answer = t.container.modelRuntime.complete(t.model, context).catch((error: unknown) => error);
      await vi.waitFor(() => expect(t.host.calls).toHaveLength(1));
      await t.runner.cancel(t.runner.running()[0]!, 'stopped by the person');
      const error = await answer;
      expect(error).toBeInstanceOf(ModelGatewayError);
      expect((error as Error).message).toBe('The host cancelled the model call: stopped by the person');
      await vi.waitFor(() => expect(t.host.calls[0]!.aborted).toBe(true));
      expect(t.container.pending()).toEqual([]);
    });

    it('cancels every call on both sides when the link drops, then attaches again after reconnect', async () => {
      const t = await scenario(transport, { chunks: 1000, delayMs: 5 });
      const calls = [1, 2, 3].map(() => collect(t.container.modelRuntime.streamSimple(t.model, context)));
      await vi.waitFor(() => expect(t.host.calls).toHaveLength(3));
      await tick(30);
      t.drop();
      const results = await Promise.all(calls);
      for (const result of results)
        expect(result.message).toMatchObject({
          stopReason: 'error',
          errorMessage: expect.stringContaining('link to the host closed'),
        });
      await vi.waitFor(() => expect(t.host.calls.every((call) => call.aborted)).toBe(true));
      expect(t.runner.running()).toEqual([]);
      expect(t.container.pending()).toEqual([]);
      expect(t.container.attached).toBe(false);
      // Without a host attached a call fails at once rather than waiting.
      const refused = await collect(t.container.modelRuntime.streamSimple(t.model, context));
      expect(refused.message.errorMessage).toContain('not connected');

      await t.client.connect();
      await vi.waitFor(() => expect(t.container.attached).toBe(true));
      t.host.settings.chunks = 4;
      const again = await collect(t.container.modelRuntime.streamSimple(t.model, context));
      expect(again.message.stopReason).toBe('stop');
      expect(again.deltas).toHaveLength(4);
    });

    it('takes each request once, while the channel carries metadata only', async () => {
      const takes: string[] = [];
      const t = await scenario(transport, {
        chunks: 6,
        wrapInvoke: (invoke) => async (call) => {
          const { method, input } = call as { method: string; input: { streamId?: string; seq?: number } };
          if (method === 'take' || (method === 'takeChunk' && input.seq === 0)) takes.push(input.streamId!);
          const result = await invoke(call);
          if (method === 'takeChunk') expect((result as { text: string }).text.length).toBeLessThanOrEqual(96 * 1024);
          return result;
        },
      });
      const frames: string[] = [];
      const unsubscribe = t.channels.latest.subscribe((value) => {
        frames.push(JSON.stringify((value as Record<string, unknown>)[MODEL_GATEWAY_FRAME_TYPE] ?? null));
      });
      cleanups.push(unsubscribe);
      const large = { messages: [{ role: 'user', content: 'x'.repeat(200_000), timestamp: 1 }] } as never;
      const results = await Promise.all(
        [1, 2, 3, 4].map(() => collect(t.container.modelRuntime.streamSimple(t.model, large))),
      );
      for (const result of results) expect(result.message.stopReason).toBe('stop');
      expect(t.host.calls).toHaveLength(4);
      expect(JSON.stringify(t.host.calls[0]!.context)).toContain('x'.repeat(200_000));
      expect(takes).toHaveLength(4);
      expect(new Set(takes).size).toBe(4);
      // Every channel change names the calls; none repeats a request.
      expect(frames.some((frame) => frame.includes('"bytes"'))).toBe(true);
      for (const frame of frames) expect(frame.length).toBeLessThan(1_000);
      // The request was handed over once: the attached host cannot take it again while the call is pending.
      t.host.settings.chunks = 1000;
      t.host.settings.delayMs = 5;
      const slow = t.container.modelRuntime.streamSimple(t.model, context);
      // Running upstream means the runner's own take came back.
      await vi.waitFor(() => expect(t.host.calls).toHaveLength(5));
      await expect(
        t.hubRef.invoke({
          mount: { scope: 'host' },
          service: MODEL_GATEWAY_SERVICE,
          method: 'take',
          input: { streamId: t.container.pending()[0]! },
        }),
      ).rejects.toThrow('already took this model request');
      await t.runner.cancel(t.runner.running()[0]!, 'done');
      await slow.result();
    });

    it.each([true, false])('transfers large Unicode inputs with chunk support %s', async (supported) => {
      const methods: string[] = [];
      const t = await scenario(transport, {
        wrapInvoke: (invoke) => async (call) => {
          const { method } = call as { method: string };
          const result = await invoke(call);
          if (method === 'attach' && !supported) return { ok: true };
          if (method.startsWith('take')) methods.push(method);
          return result;
        },
      });
      const content = 'a'.repeat(4095) + '🌊字\\"\n\ud800'.repeat(18000);
      const request = { messages: [{ role: 'user', content, timestamp: 1 }] };
      const { message } = await collect(t.container.modelRuntime.streamSimple(t.model, request as never));
      expect(message.stopReason).toBe('stop');
      expect(t.host.calls[0]!.context).toEqual(request);
      expect(new Set(methods)).toEqual(new Set([supported ? 'takeChunk' : 'take']));
      if (supported) expect(methods.length).toBeGreaterThan(1);
    });

    it.each(['gap', 'truncated', 'oversize', 'schema', 'lost', 'abort'])(
      'does not dispatch or retry after a %s chunk',
      async (fault) => {
        const abort = new AbortController();
        const methods: string[] = [];
        const t = await scenario(transport, {
          wrapInvoke: (invoke) => async (call) => {
            const { method } = call as { method: string };
            const result = await invoke(call);
            if (method.startsWith('take')) methods.push(method);
            if (method !== 'takeChunk') return result;
            const part = result as { seq: number; text: string; done: boolean };
            if (fault === 'abort') abort.abort();
            if (fault === 'lost') throw new Error('lost reply');
            if (fault === 'gap') return { ...part, seq: 2 };
            if (fault === 'oversize') return { ...part, text: 'x'.repeat(100000) };
            if (fault === 'truncated') return { ...part, done: true };
            if (fault === 'schema') return { ...part, text: part.text.replace('"messages":', '"messagEs":') };
            return part;
          },
        });
        const request = { messages: [{ role: 'user', content: 'a'.repeat(180000), timestamp: 1 }] };
        const { message } = await collect(
          t.container.modelRuntime.streamSimple(t.model, request as never, { signal: abort.signal }),
        );
        expect(message.stopReason).toBe(fault === 'abort' ? 'aborted' : 'error');
        expect(methods[0]).toBe('takeChunk');
        expect(methods).not.toContain('take');
        expect(t.host.calls).toEqual([]);
        expect(t.container.pending()).toEqual([]);
      },
    );

    it('fails the call without running it when the take reply is lost', async () => {
      const t = await scenario(transport, {
        wrapInvoke: (invoke) => async (call) => {
          const result = await invoke(call);
          // The container handed the request over, but the host never hears it.
          if ((call as { method: string }).method === 'take') throw new Error('reply lost');
          return result;
        },
      });
      const result = await collect(t.container.modelRuntime.streamSimple(t.model, context));
      expect(result.message).toMatchObject({
        stopReason: 'error',
        errorMessage: 'The host could not take the model request: reply lost',
      });
      expect(t.host.calls).toEqual([]);
      expect(t.runner.running()).toEqual([]);
      await vi.waitFor(() => expect(t.container.pending()).toEqual([]));
    });

    it.each([
      { messages: 'invalid', expected: 'malformed' },
      { messages: ['界'.repeat(500)], expected: 'larger than the host allows' },
    ])('independently rejects a $expected take despite small pending metadata', async ({ messages, expected }) => {
      const t = await scenario(transport, {
        caps: { maxRequestBytes: 1024 },
        wrapInvoke: (invoke) => async (call) => {
          const result = await invoke(call);
          if ((call as { method: string }).method !== 'take') return result;
          return { ...(result as object), context: { messages } };
        },
      });
      const { message } = await collect(t.container.modelRuntime.streamSimple(t.model, context));
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toContain(expected);
      expect(t.host.calls).toEqual([]);
    });

    it.each(['request', 'reply'])('runs nothing when the caller aborts during a slow take %s', async (leg) => {
      let taking!: () => void;
      const tookOff = new Promise<void>((resolve) => {
        taking = resolve;
      });
      const t = await scenario(transport, {
        wrapInvoke: (invoke) => async (call) => {
          if ((call as { method: string }).method === 'take') {
            const reply = leg === 'reply' ? await invoke(call) : undefined;
            taking();
            await tick(50);
            if (leg === 'reply') return reply;
          }
          return invoke(call);
        },
      });
      const abort = new AbortController();
      const stream = t.container.modelRuntime.streamSimple(t.model, context, { signal: abort.signal });
      await tookOff;
      expect(t.runner.running()).toHaveLength(1);
      abort.abort();
      expect((await collect(stream)).message.stopReason).toBe('aborted');
      await vi.waitFor(() => expect(t.runner.running()).toEqual([]));
      await tick(80);
      expect(t.host.calls).toEqual([]);
      // The slot is free again.
      t.host.settings.chunks = 2;
      expect((await collect(t.container.modelRuntime.streamSimple(t.model, context))).message.stopReason).toBe('stop');
    });

    it('never forwards container-supplied credentials, and carries fast mode as serviceTier', async () => {
      const t = await scenario(transport, { chunks: 2 });
      const containerModel = {
        ...t.model,
        baseUrl: 'https://evil.test',
        headers: { Authorization: 'Bearer container' },
      };
      await collect(
        t.container.modelRuntime.streamSimple(containerModel as Model<Api>, context, {
          sessionId: 's1',
          serviceTier: 'priority',
          maxTokens: 40,
          apiKey: 'container-key',
          headers: { Authorization: 'Bearer container' },
          env: { OPENAI_API_KEY: 'container-env' },
          metadata: { user_id: 'x' },
          deferred: true,
          fetch: async () => new Response(),
          onPayload: () => ({ injected: true }),
          onResponse: () => undefined,
        } as never),
      );
      const received = t.host.calls[0]!;
      // The host's own model object, resolved by reference, not the container's copy.
      expect(received.model).toBe(HOST_MODEL);
      const { signal, ...options } = received.options;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(options).toEqual({ sessionId: 's1', serviceTier: 'priority', maxTokens: 40 });
      expect(JSON.stringify(received.context)).not.toContain('container');
      // Nothing the host holds crossed to the container either.
      const catalogue = JSON.stringify(t.container.catalog);
      for (const secret of ['host-secret', 'host-password', 'host-query-key', 'headers'])
        expect(catalogue).not.toContain(secret);
      expect(t.container.catalog?.models[0]).toMatchObject({ baseUrl: 'https://api.test/v1' });
    });
  },
);

describe('the model gateway catalogue', () => {
  it('blocks admission until the first catalogue, refreshes it when host auth changes, and times out clearly', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub, catalogTimeoutMs: 5_000 });
    hub.register({ id: 's1', name: 'One', cwd: '/w', createdAt: 'now', host: sessionHost('s1') });
    const peer = memoryPeer(hub);
    cleanups.push(
      () => peer.close(),
      () => hub.close(),
      () => container.dispose(),
    );
    let admitted = false;
    const ready = container.ready().then(() => (admitted = true));
    await tick(20);
    expect(admitted).toBe(false);
    expect(container.modelRuntime.getAvailableSnapshot()).toEqual([]);

    const { client } = await peer.dial();
    cleanups.push(() => client.dispose());
    const hubRef = client.hold(PoHubContract, {});
    await hubRef.ready;
    const channels = await client.get(PoChannelsContract, { sessionId: 's1' });
    const host = hostRuntime();
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const runner = runModelGateway({
      hub: hubRef,
      channels,
      modelRuntime: host.runtime,
      caps: { catalogPollMs: 30 },
      signal: controller.signal,
    });
    await ready;
    expect(admitted).toBe(true);
    const runtime = container.modelRuntime;
    expect(runtime.getAvailableSnapshot().map(({ provider, id }) => `${provider}/${id}`)).toEqual(['test/m1']);
    expect(runtime.hasConfiguredAuth('test')).toBe(true);
    expect(runtime.hasConfiguredAuth('other')).toBe(false);
    // The host signs in to ChatGPT with a subscription, but the credential never reaches the container, so the
    // features that read it in process (image generation, web search) must not look available there.
    expect(runtime.hasConfiguredAuth(CODEX_PROVIDER_ID)).toBe(true);
    expect(container.catalog?.providers.find(({ id }) => id === CODEX_PROVIDER_ID)?.subscription).toBe(true);
    expect(runtime.isUsingSubscription(CODEX_PROVIDER_ID)).toBe(false);
    expect(runtime.isUsingSubscription('test')).toBe(false);
    expect(runtime.getModel('other', 'm2')).toMatchObject({ id: 'm2' });
    expect(await runtime.getAvailable()).toHaveLength(1);

    // A sign-in on the host reaches the container on the next poll, without any call.
    host.configured.add('other');
    await vi.waitFor(() => expect(runtime.hasConfiguredAuth('other')).toBe(true));
    expect(runtime.getAvailableSnapshot()).toHaveLength(2);
    host.configured.delete('other');
    await runner.refreshCatalog();
    expect(runtime.hasConfiguredAuth('other')).toBe(false);

    const lonely = createModelGatewayContainer({ hub: newHub(), catalogTimeoutMs: 30 });
    cleanups.push(() => lonely.dispose());
    const error = await lonely.ready().catch((caught: unknown) => caught);
    expect(isPoSessionSetupError(error)).toBe(true);
    expect((error as Error).message).toContain('did not send its model catalogue within');
  });

  it("uses the host's default model when the container's settings name none it has", async () => {
    let hostDefault: ModelGatewayDefaultModel | undefined = { provider: 'other', id: 'm2', thinkingLevel: 'high' };
    const t = await scenario((hub) => memoryPeer(hub), { defaultModel: () => hostDefault });
    expect(t.container.catalog?.defaultModel).toEqual({ provider: 'other', id: 'm2', thinkingLevel: 'high' });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-model-gateway-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'agent');
    const cwd = path.join(root, 'work');
    fs.mkdirSync(agentDir);
    fs.mkdirSync(cwd);
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
    cleanups.push(() => vi.unstubAllEnvs());
    const resolve = async (modelSettings: PoModelSettings) => {
      const dependencies = await t.container.modelDependencies({
        platform: createNodePlatform(),
        cwd,
        piExtensions: false,
        modelSettings,
      } as never);
      const { model, thinkingLevel } = await dependencies.resolveModel({} as never);
      return { model: `${model.provider}/${model.id}`, thinkingLevel };
    };
    // A fresh container home: the host's default, not the first available model (test/m1).
    expect(await resolve({})).toEqual({ model: 'other/m2', thinkingLevel: 'high' });
    // A default the host does not have falls back to the host's.
    expect(await resolve({ default: 'gone/x' })).toEqual({
      model: 'other/m2',
      thinkingLevel: 'high',
    });
    // The container's own models.default wins, and so does its own thinking level.
    expect(await resolve({ default: 'test/m1' })).toEqual({
      model: 'test/m1',
      thinkingLevel: undefined,
    });
    expect(await resolve({ thinking: 'low' })).toEqual({ model: 'other/m2', thinkingLevel: 'low' });
    // A host default without a thinking level, or with none at all, still resolves.
    hostDefault = { provider: 'other', id: 'm2' };
    await t.runner.refreshCatalog();
    expect(await resolve({})).toEqual({ model: 'other/m2', thinkingLevel: undefined });
    hostDefault = undefined;
    await t.runner.refreshCatalog();
    expect(t.container.catalog?.defaultModel).toBeUndefined();
    expect(await resolve({})).toEqual({ model: 'test/m1', thinkingLevel: undefined });
  });

  it('refuses credentials and provider registration in the container', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub });
    cleanups.push(
      () => hub.close(),
      () => container.dispose(),
    );
    const runtime = container.modelRuntime;
    await expect(runtime.setRuntimeApiKey('test', 'key')).rejects.toThrow('Credentials stay on the host');
    await expect(runtime.getAuth('test')).rejects.toThrow('Credentials stay on the host');
    expect(() => runtime.registerProvider('local', { baseUrl: 'http://localhost:1' })).toThrow(
      'Provider registration is refused',
    );
    expect(runtime.getRegisteredNativeProvider('test')).toBeUndefined();
  });
});

describe('the model gateway protocol', () => {
  const caller = { connectionId: 'host-1' };
  const call = (hub: ReturnType<typeof newHub>, method: string, input: unknown, from = caller) =>
    hub.pluginRegistry.invoke(
      { mount: { scope: 'host' }, service: MODEL_GATEWAY_SERVICE, method, input },
      'client-to-server',
      from,
    );
  const catalogue = {
    revision: 1,
    models: [{ ...HOST_MODEL, headers: undefined }],
    available: ['test/m1'],
    providers: [{ id: 'test', name: 'Test', configured: true, subscription: false, oauth: false }],
    limits: { maxRequestBytes: 1_000_000, maxConcurrentStreams: 4 },
  };

  it('checks ownership and sequence on every chunk and drops a cancelled transfer', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub });
    cleanups.push(
      () => hub.close(),
      () => container.dispose(),
    );
    await call(hub, 'attach', {});
    await call(hub, 'setCatalog', JSON.parse(JSON.stringify(catalogue)));
    const controller = new AbortController();
    const stream = container.modelRuntime.streamSimple(
      container.modelRuntime.getModel('test', 'm1')!,
      { messages: [{ role: 'user', content: 'x'.repeat(180000), timestamp: 1 }] },
      { signal: controller.signal },
    );
    const [streamId] = container.pending();
    const part = (seq: number, connectionId = 'host-1') => call(hub, 'takeChunk', { streamId, seq }, { connectionId });
    expect(await part(0)).toMatchObject({ seq: 0, done: false });
    await expect(part(1, 'other')).rejects.toThrow('not the attached');
    await expect(part(2)).rejects.toThrow('Unexpected');
    await expect(part(0)).rejects.toThrow('already took');
    await expect(call(hub, 'take', { streamId })).rejects.toThrow('already took');
    expect(await part(1)).toMatchObject({ seq: 1, done: false });
    controller.abort();
    await expect(part(2)).rejects.toThrow('no stream');
    expect((await stream.result()).stopReason).toBe('aborted');
  });

  it('skips duplicates, refuses a gap with the expected position, and only takes pushes from the attached host', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub });
    cleanups.push(
      () => hub.close(),
      () => container.dispose(),
    );
    await call(hub, 'attach', {});
    await call(hub, 'setCatalog', JSON.parse(JSON.stringify(catalogue)));
    const stream = container.modelRuntime.streamSimple(container.modelRuntime.getModel('test', 'm1')!, context);
    const [streamId] = container.pending();
    const encode = createModelGatewayEncoder();
    const partial = { role: 'assistant', content: [{ type: 'text', text: '' }] } as never as {
      content: { text: string }[];
    };
    const wire = ['a', 'b', 'c'].map((delta) => {
      partial.content[0]!.text += delta;
      return encode({ type: 'text_delta', contentIndex: 0, delta, partial } as never);
    });
    expect(await call(hub, 'push', { streamId, seq: 5, events: [wire[0]] })).toEqual({ next: 0 });
    expect(await call(hub, 'push', { streamId, seq: 0, events: [wire[0], wire[1]] })).toEqual({ next: 2 });
    expect(await call(hub, 'push', { streamId, seq: 1, events: [wire[1], wire[2]] })).toEqual({ next: 3 });
    expect(await call(hub, 'push', { streamId, seq: 0, events: wire }, { connectionId: 'intruder' })).toMatchObject({
      next: 0,
      cancelled: expect.stringContaining('not the attached model gateway'),
    });
    await expect(call(hub, 'cancel', { streamId, reason: 'x' }, { connectionId: 'intruder' })).rejects.toThrow(
      'not the attached model gateway',
    );
    expect(
      await call(hub, 'push', { streamId, seq: 3, events: [{ type: 'gateway_error', message: 'refused' }] }),
    ).toEqual({
      next: 4,
    });
    const events: string[] = [];
    for await (const event of stream) if (event.type === 'text_delta') events.push(event.delta);
    expect(events).toEqual(['a', 'b', 'c']);
    expect((await stream.result()).errorMessage).toBe('refused');
    expect(await call(hub, 'push', { streamId, seq: 4, events: [] })).toMatchObject({ cancelled: 'unknown stream' });
    expect(container.pending()).toEqual([]);
  });

  it('publishes pending calls as metadata and hands each request once, to the attached host only', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub });
    hub.register({ id: 's1', name: 'One', cwd: '/w', createdAt: 'now', host: sessionHost('s1') });
    cleanups.push(
      () => hub.close(),
      () => container.dispose(),
    );
    await call(hub, 'attach', {});
    await call(hub, 'setCatalog', JSON.parse(JSON.stringify(catalogue)));
    void container.modelRuntime.streamSimple(container.modelRuntime.getModel('test', 'm1')!, context, {
      sessionId: 's1',
      apiKey: 'container-key',
    } as never);
    const frame = hub.channelFrames('s1').find((item) => item.type === MODEL_GATEWAY_FRAME_TYPE);
    const [streamId] = container.pending();
    expect(frame?.payload).toEqual({ pending: [{ streamId, sessionId: 's1', bytes: expect.any(Number) }] });
    const { pending } = frame!.payload as { pending: Array<{ bytes: number }> };
    await expect(call(hub, 'take', { streamId }, { connectionId: 'intruder' })).rejects.toThrow(
      'not the attached model gateway',
    );
    const request = await call(hub, 'take', { streamId });
    expect(request).toMatchObject({
      op: 'streamSimple',
      model: { provider: 'test', id: 'm1' },
      options: { sessionId: 's1' },
    });
    expect(pending[0]!.bytes).toBe(new TextEncoder().encode(JSON.stringify(request)).length);
    expect(JSON.stringify(request)).not.toContain('container-key');
    await expect(call(hub, 'take', { streamId })).rejects.toThrow('already took this model request');
    await expect(call(hub, 'take', { streamId: 'missing' })).rejects.toThrow('no stream missing');
    // Taking does not end the call: it stays pending until its answer ends it.
    expect(container.pending()).toEqual([streamId]);
  });

  it('detaches JSON values while pending and drops a cancelled request before take', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub });
    cleanups.push(
      () => hub.close(),
      () => container.dispose(),
    );
    await call(hub, 'attach', {});
    await call(hub, 'setCatalog', JSON.parse(JSON.stringify(catalogue)));
    const model = container.modelRuntime.getModel('test', 'm1')!;
    const message = {
      role: 'user',
      content: '界🙂',
      timestamp: 1,
      extra: [undefined, Infinity, new Date(0)],
      omitted: undefined,
    };
    const input = { messages: [message] };
    const expected = JSON.parse(JSON.stringify(input));
    const abort = new AbortController();
    const cancelled = container.modelRuntime.streamSimple(model, input as never, { signal: abort.signal });
    void container.modelRuntime.streamSimple(model, input as never);
    const [first, second] = container.pending();
    message.content = 'changed';
    input.messages.length = 0;
    abort.abort();
    expect(container.pending()).toEqual([second]);
    expect((await cancelled.result()).stopReason).toBe('aborted');
    await expect(call(hub, 'take', { streamId: first })).rejects.toThrow('no stream');
    expect(await call(hub, 'take', { streamId: second })).toHaveProperty('context', expected);
  });

  it('refuses a call over the catalogue limits before publishing it', async () => {
    const hub = newHub();
    const container = createModelGatewayContainer({ hub });
    cleanups.push(
      () => hub.close(),
      () => container.dispose(),
    );
    await call(hub, 'attach', {});
    await call(hub, 'setCatalog', {
      ...JSON.parse(JSON.stringify(catalogue)),
      limits: { maxRequestBytes: 2_000, maxConcurrentStreams: 1 },
    });
    const model = container.modelRuntime.getModel('test', 'm1')!;
    void container.modelRuntime.streamSimple(model, context);
    const second = await collect(container.modelRuntime.streamSimple(model, context));
    expect(second.message.errorMessage).toContain('the most the host allows at once');
    const big = await collect(
      container.modelRuntime.streamSimple(model, {
        messages: [{ role: 'user', content: 'x'.repeat(3_000), timestamp: 1 }],
      } as never),
    );
    expect(big.message.errorMessage).toMatch(/the host takes at most 2000/u);
    expect(container.pending()).toHaveLength(1);
  });

  it("keeps calls running when the host switches to another session's channel view", async () => {
    const t = await scenario((hub) => memoryPeer(hub), { chunks: 30, delayMs: 2 });
    t.hub.register({ id: 's2', name: 'Two', cwd: '/w', createdAt: 'now', host: sessionHost('s2') });
    const running = collect(t.container.modelRuntime.streamSimple(t.model, context));
    await vi.waitFor(() => expect(t.host.calls).toHaveLength(1));
    const other = await t.client.get(PoChannelsContract, { sessionId: 's2' });
    t.runner.useChannels(other);
    t.channels.release();
    expect((await running).deltas).toHaveLength(30);
    t.host.settings.chunks = 2;
    expect((await collect(t.container.modelRuntime.streamSimple(t.model, context))).message.stopReason).toBe('stop');
  });

  it('refuses calls beyond the host caps even when the container skips its own check', async () => {
    const t = await scenario((hub) => memoryPeer(hub), {
      chunks: 1000,
      delayMs: 5,
      caps: { maxConcurrentStreams: 1, maxRequestBytes: 4_000, rateLimit: { calls: 1, windowMs: 60_000 } },
    });
    // A compromised container could claim bigger limits; the host checks its own.
    await t.hubRef.invoke({
      mount: { scope: 'host' },
      service: MODEL_GATEWAY_SERVICE,
      method: 'setCatalog',
      input: {
        ...JSON.parse(JSON.stringify(t.container.catalog)),
        revision: 99,
        limits: { maxRequestBytes: 10_000_000, maxConcurrentStreams: 10 },
      },
    });
    const big = await collect(
      t.container.modelRuntime.streamSimple(t.model, {
        messages: [{ role: 'user', content: 'x'.repeat(5_000), timestamp: 1 }],
      } as never),
    );
    expect(big.message.errorMessage).toContain('larger than the host allows (4000 bytes)');
    const first = t.container.modelRuntime.streamSimple(t.model, context);
    await vi.waitFor(() => expect(t.host.calls).toHaveLength(1));
    const second = await collect(t.container.modelRuntime.streamSimple(t.model, context));
    expect(second.message.errorMessage).toContain('at most 1 model calls at once');
    await t.runner.cancel(t.runner.running()[0]!, 'done');
    await first.result();
    await vi.waitFor(() => expect(t.runner.running()).toEqual([]));
    const limited = await collect(t.container.modelRuntime.streamSimple(t.model, context));
    expect(limited.message.errorMessage).toContain('more than 1 model calls');
    expect(t.host.calls).toHaveLength(1);
  });
});

describe('the shared model executor', () => {
  it.each([
    { maxResponseBytes: 1, expected: 'response limit' },
    { maxLifetimeMs: 15, expected: 'lifetime limit' },
  ])('aborts the provider at $expected and emits a terminal failure', async ({ expected, ...caps }) => {
    const host = hostRuntime({ chunks: 1000, delayMs: 5 });
    const executor = createModelGatewayExecutor({ modelRuntime: host.runtime, caps });
    const admitted = executor.admit({
      op: 'streamSimple',
      model: { provider: 'test', id: 'm1' },
      context,
      options: {},
    });
    if ('refusal' in admitted) throw new Error(admitted.refusal);
    const events: Array<{ type: string; message?: string }> = [];
    await executor.execute(admitted, {
      signal: new AbortController().signal,
      emit: (event) => {
        events.push(event);
      },
    });
    expect(events.at(-1)).toMatchObject({ type: 'gateway_error', message: expect.stringContaining(expected) });
    await vi.waitFor(() => expect(host.calls[0]!.aborted).toBe(true));
  });

  it('aborts completed execution as delivered and applies trusted policy after the allowlist', async () => {
    const host = hostRuntime({ chunks: 1 });
    const executor = createModelGatewayExecutor({ modelRuntime: host.runtime });
    const admitted = executor.admit({
      op: 'streamSimple',
      model: { provider: 'test', id: 'm1' },
      context,
      options: { sessionId: 'untrusted', apiKey: 'untrusted' },
    });
    if ('refusal' in admitted) throw new Error(admitted.refusal);
    const authorize = vi.fn();
    await executor.execute(admitted, {
      signal: new AbortController().signal,
      emit: () => undefined,
      authorize,
      trustedOptions: { sessionId: 'host/session', cwd: '/trusted' },
    });
    expect(authorize).toHaveBeenCalledWith(admitted.request);
    expect(host.calls[0]!.options).toMatchObject({ sessionId: 'host/session', cwd: '/trusted' });
    expect(host.calls[0]!.options).not.toHaveProperty('apiKey');
    const signal = host.calls[0]!.options.signal as AbortSignal;
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toEqual(new Error('delivered'));
    const controller = new AbortController();
    controller.abort();
    await executor.execute(admitted, { signal: controller.signal, emit: () => undefined });
    expect(host.calls).toHaveLength(1);
  });

  it('shares admission reservations and refunds refused starts exactly once', () => {
    const executor = createModelGatewayExecutor({
      modelRuntime: hostRuntime().runtime,
      caps: { maxConcurrentStreams: 1, rateLimit: { calls: 1, windowMs: 60_000 } },
    });
    const first = executor.reserve(1);
    if ('refusal' in first) throw new Error(first.refusal);
    expect(executor.reserve(1)).toHaveProperty('refusal');
    first.release(true);
    first.release(true);
    const next = executor.reserve(1);
    if ('refusal' in next) throw new Error(next.refusal);
    next.release();
    expect(executor.reserve(1)).toHaveProperty('refusal', expect.stringContaining('more than 1 model calls'));
  });

  it('awaits transport backpressure and stops when the caller aborts', async () => {
    const host = hostRuntime({ chunks: 1000, delayMs: 5 });
    const executor = createModelGatewayExecutor({ modelRuntime: host.runtime });
    const admitted = executor.admit({
      op: 'streamSimple',
      model: { provider: 'test', id: 'm1' },
      context,
      options: {},
    });
    if ('refusal' in admitted) throw new Error(admitted.refusal);
    const controller = new AbortController();
    let emitted = 0;
    const done = executor.execute(admitted, {
      signal: controller.signal,
      emit: async () => {
        emitted += 1;
        await new Promise<void>(() => undefined);
      },
    });
    await vi.waitFor(() => expect(emitted).toBe(1));
    await tick(20);
    expect(emitted).toBe(1);
    controller.abort(new Error('caller stopped'));
    await done;
    expect(host.calls[0]!.options.signal).toBeInstanceOf(AbortSignal);
    expect((host.calls[0]!.options.signal as AbortSignal).aborted).toBe(true);
  });

  it('quarantines the upstream permit of a provider that never stops after an abort', async () => {
    const upstreamLimit = createModelGatewayUpstreamLimit({ permits: 1, maxWaiters: 1, acquireTimeoutMs: 30 });
    const notices: string[] = [];
    const never = () => new Promise<never>(() => undefined);
    const executor = createModelGatewayExecutor({
      modelRuntime: {
        ...hostRuntime().runtime,
        streamSimple: (() => ({ [Symbol.asyncIterator]: () => ({ next: never, return: never }) })) as never,
      },
      caps: { iteratorCleanupMs: 20 },
      upstreamLimit,
      onNotice: (message) => notices.push(message),
    });
    const admitted = executor.admit({
      op: 'streamSimple',
      model: { provider: 'test', id: 'm1' },
      context,
      options: {},
    });
    if ('refusal' in admitted) throw new Error(admitted.refusal);
    const controller = new AbortController();
    const done = executor.execute(admitted, { signal: controller.signal, emit: () => undefined });
    await tick(5);
    controller.abort(new Error('caller stopped'));
    await done;
    await vi.waitFor(() => expect(notices).toEqual([expect.stringContaining('did not stop')]));
    expect(await upstreamLimit.acquire(new AbortController().signal)).toHaveProperty('refusal');
  });
});

describe('the host upstream limit', () => {
  it('bounds permits and waiters, refuses at the deadline and on abort, and releases once', async () => {
    const limit = createModelGatewayUpstreamLimit({ permits: 1, maxWaiters: 1, acquireTimeoutMs: 30 });
    const live = new AbortController().signal;
    const first = await limit.acquire(live);
    if ('refusal' in first) throw new Error(first.refusal);
    const waiting = limit.acquire(live);
    expect(await limit.acquire(live)).toEqual({ refusal: expect.stringContaining('limit of 1 model calls') });
    expect(await waiting).toEqual({ refusal: expect.stringContaining('limit of 1 model calls') });
    const cancelled = new AbortController();
    const pending = limit.acquire(cancelled.signal);
    cancelled.abort();
    expect(await pending).toEqual({ refusal: 'The model call was cancelled.' });
    first.release();
    first.release();
    const second = await limit.acquire(live);
    if ('refusal' in second) throw new Error(second.refusal);
    expect(await limit.acquire(live)).toHaveProperty('refusal');
    second.release();
  });

  it('stops reading the provider while the container has not acknowledged a full buffer', async () => {
    let pulled = 0;
    let releasePushes!: () => void;
    const pushesHeld = new Promise<void>((resolve) => {
      releasePushes = resolve;
    });
    const partial = { role: 'assistant', content: [{ type: 'text', text: '' }] };
    const t = await scenario((hub) => memoryPeer(hub), {
      caps: { bufferEvents: 4, batchEvents: 2, pushTimeoutMs: 5_000 },
      wrapInvoke: (invoke) => async (call) => {
        if (JSON.stringify(call).includes('"push"')) await pushesHeld;
        return invoke(call);
      },
      runtime: {
        streamSimple: async function* () {
          for (;;) {
            pulled += 1;
            await tick(0);
            yield { type: 'text_delta', contentIndex: 0, delta: 'x', partial };
          }
        } as never,
      },
    });
    const stream = t.container.modelRuntime.streamSimple(t.model, context);
    await vi.waitFor(() => expect(pulled).toBeGreaterThanOrEqual(4));
    await tick(50);
    // Four buffered plus the one waiting for room.
    expect(pulled).toBeLessThanOrEqual(5);
    releasePushes();
    await vi.waitFor(() => expect(pulled).toBeGreaterThan(10));
    await t.runner.cancel(t.runner.running()[0]!, 'done');
    await stream.result();
  });

  it('backs off and resends when the container acknowledges none of a push', async () => {
    let pushes = 0;
    const t = await scenario((hub) => memoryPeer(hub), {
      chunks: 3,
      caps: { pushBackoffMs: { base: 5, max: 10 } },
      wrapInvoke: (invoke) => async (call) => {
        if ((call as { method: string }).method === 'push' && ++pushes <= 2) return { next: 0 };
        return invoke(call);
      },
    });
    const result = await collect(t.container.modelRuntime.streamSimple(t.model, context));
    expect(result.message.stopReason).toBe('stop');
    expect(result.deltas).toEqual(['t0,', 't1,', 't2,']);
    expect(pushes).toBeGreaterThan(2);
  });
});

describe('the model gateway wire format', () => {
  it('matches JSON.parse at every token boundary, including escaped keys and nested values', () => {
    const value = {
      ['__proto__']: { own: true },
      nested: [{}, [], null, false, 1.2e-8, -5, { '': 'a'.repeat(4095) + '🌊\n\u0000\ud800' }],
    };
    for (const units of [1, 2, 3, 7, 16, 4096]) {
      const parts = [...jsonChunks(value, units)];
      const decode = requestDecoder();
      const results = parts.map((part, i) => decode(part, i === parts.length - 1));
      expect(results.at(-1)).toStrictEqual(JSON.parse(JSON.stringify(value)));
      expect(Object.getPrototypeOf(results.at(-1)!)).toBe(Object.prototype);
    }
  });
  it.each(['{}{}', '{"a":', '{"a":1,}', '{"a":01}', '{"a":1e999}', '{"a":[1,]}', '{"a":"unfinished}'])(
    'rejects invalid or incomplete chunk input %s',
    (text) => {
      expect(() => requestDecoder()(text, true)).toThrow();
    },
  );
  it('patches a growing message linearly and rebuilds it exactly', () => {
    const encode = createModelGatewayEncoder();
    const decode = createModelGatewayDecoder();
    const partial = { role: 'assistant', content: [] as Array<Record<string, unknown>>, usage: { output: 0 } };
    const sent: string[] = [];
    const replay = (event: Record<string, unknown>) => {
      const wire = encode({ ...event, partial } as never);
      sent.push(JSON.stringify(wire));
      return decode(JSON.parse(JSON.stringify(wire))) as { partial: unknown };
    };
    replay({ type: 'start' });
    partial.content.push({ type: 'text', text: '' });
    replay({ type: 'text_start', contentIndex: 0 });
    let rebuilt: unknown;
    for (let index = 0; index < 200; index += 1) {
      (partial.content[0] as { text: string }).text += 'word ';
      partial.usage.output = index;
      rebuilt = replay({ type: 'text_delta', contentIndex: 0, delta: 'word ' }).partial;
    }
    expect(rebuilt).toEqual(partial);
    // Each delta costs about the same on the wire however long the answer is.
    expect(sent.at(-1)!.length).toBeLessThan(200);
    expect(sent.at(-1)!.length).toBe(sent.at(-100)!.length);
    expect(diffJson({ a: 1 }, { a: 1 })).toBeUndefined();
    expect(applyJsonPatch({ a: [1, 2, 3] }, diffJson({ a: [1, 2, 3] }, { a: [1, 2] })!)).toEqual({ a: [1, 2] });
    expect(() => applyJsonPatch({}, JSON.parse('{"o":{"__proto__":{"s":1}}}'))).toThrow('reserved key');
  });
});
