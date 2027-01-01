import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';

import { createHeadlessProtocol } from '@agimon-ai/po-core/headlessProtocol';
import { createModelGatewayContainer, runModelGateway } from '@agimon-ai/po-core/modelGateway';
import { createHeadlessHub } from '@agimon-ai/po-core/server';
import {
  createProtocolClient,
  createTextLink,
  PoChannelsContract,
  PoHubContract,
} from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import type { Message } from '@earendil-works/pi-ai';
import { stream } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import WebSocket, { WebSocketServer } from 'ws';

import { requireTestEnvironment, stageMemory } from './copilotMetrics.ts';

// Dedicated processes keep the fixture builder, HTTP sink and observer out of both RSS totals.
requireTestEnvironment(process.env.PROBE_ENVIRONMENT);
requireTestEnvironment(process.env.PO_ENVIRONMENT);
if (!process.send || !global.gc) throw new Error('Run from the isolated gateway benchmark');
const [role, endpoint, port] = process.argv.slice(2);
const frames = { maxSent: 0, maxReceived: 0 };
const report = (stage: string, bytes?: number) => process.send!({ stage, bytes, ...frames, ...stageMemory() });
async function collect() {
  for (let i = 0; i < 3; i++) {
    await tick();
    global.gc!();
  }
}
function link(socket: WebSocket) {
  const channel = createTextLink({
    send(text) {
      frames.maxSent = Math.max(frames.maxSent, Buffer.byteLength(text));
      socket.send(text);
    },
    close: () => socket.close(),
  });
  socket.on('message', (data: Buffer) => {
    frames.maxReceived = Math.max(frames.maxReceived, data.length);
    channel.deliver(new TextDecoder().decode(data));
  });
  socket.on('close', () => channel.ended('closed'));
  return channel.link;
}

async function container() {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: async () => {} } as never,
    readGitStatus: async () => undefined,
  });
  const gateway = createModelGatewayContainer({ hub });
  const runtime = {
    sessionId: 'probe',
    laneName: 'main',
    exited: new Promise(() => {}),
    onPresentationFrame: () => () => {},
    readEntries: async () => ({ entries: [], leafId: null }),
    readState: async () => ({ sessionId: 'probe', thinkingLevel: 'off', isStreaming: false }),
    readLifecycle: async () => ({ operation: null, paused: false, revision: 0, queue: [] }),
    listCommands: () => [],
    availableModels: async () => [],
    availableThinkingLevels: async () => [],
    getSessionStats: async () => ({}),
  };
  hub.register({
    id: 'probe',
    name: 'Probe',
    cwd: process.cwd(),
    createdAt: 'now',
    host: {
      runtime,
      onPresentationFrame: runtime.onPresentationFrame,
      dispose: async () => undefined,
      canDispatch: () => true,
    } as never,
  });
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const path = '/' + crypto.randomUUID();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path });
  server.on('connection', (socket) => protocol.accept(link(socket)));
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('No local gateway');
  process.send!({ stage: 'listen', endpoint: address.port + path });
  await gateway.ready();
  const model = gateway.modelRuntime.getModel('openai-codex', 'probe')!;
  const run = async (messages: Message[]) => {
    const result = await gateway.modelRuntime.stream(model, { messages }).result();
    if (result.stopReason !== 'stop' || gateway.pending().length)
      throw new Error(result.errorMessage ?? 'Incomplete gateway delivery');
  };
  await run([{ role: 'user', content: 'warm', timestamp: 1 }]);
  report('warm');
  return async (command: string) => {
    if (command === 'run') {
      await run(JSON.parse(readFileSync(endpoint!, 'utf8')));
      report('done');
    } else if (command === 'close') {
      gateway.dispose();
      await protocol.close();
      await hub.close();
      server.close();
    }
  };
}

function provider() {
  if (!/^\d+$/u.test(port!)) throw new Error('Invalid local sink');
  const model = {
    id: 'probe',
    name: 'Probe',
    api: 'openai-codex-responses' as const,
    provider: 'openai-codex',
    baseUrl: 'http://127.0.0.1:' + port,
    reasoning: false,
    input: ['text' as const],
    contextWindow: 2000000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const claim = btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } }));
  const send = (context: Parameters<typeof normalizeContext>[0], options?: Parameters<typeof stream>[2]) =>
    stream(model, normalizeContext(context), {
      ...options,
      apiKey: 'test.' + claim + '.test',
      transport: 'sse',
      maxRetries: 0,
    });
  return { model, send };
}

// Diagnostic floor only: charge normalization, SDK shaping, compression and HTTP,
// not the caller's already materialized input. Keep that same input live at both boundaries.
async function sdk() {
  const { send } = provider();
  const run = async (messages: Message[]) => {
    const result = await send({ messages }).result();
    if (result.stopReason !== 'stop') throw new Error(result.errorMessage ?? 'Incomplete provider delivery');
  };
  await run([{ role: 'user', content: 'warm', timestamp: 1 }]);
  const messages: Message[] = JSON.parse(readFileSync(endpoint!, 'utf8'));
  report('warm');
  return async (command: string) => {
    if (command === 'run') {
      await run(messages);
      report('done');
    }
  };
}

async function host() {
  if (!/^\d+\/[a-f0-9-]+$/u.test(endpoint!) || !/^\d+$/u.test(port!)) throw new Error('Invalid loopback address');
  const client = createProtocolClient({
    name: 'host',
    openLink: async () => {
      const socket = new WebSocket('ws://127.0.0.1:' + endpoint);
      const result = link(socket);
      await once(socket, 'open');
      return result;
    },
  });
  await client.connect();
  const hub = await client.get(PoHubContract, {});
  const channels = await client.get(PoChannelsContract, { sessionId: 'probe' });
  const { model, send } = provider();
  const controller = new AbortController();
  const runner = runModelGateway({
    hub,
    channels,
    signal: controller.signal,
    onNotice: (message) => process.stderr.write(message + '\n'),
    modelRuntime: {
      getModel: () => model,
      hasConfiguredAuth: () => true,
      getProviders: () => [],
      getAllModels: () => [model],
      getAvailable: async () => [model],
      isUsingSubscription: () => false,
      streamSimple: () => {
        throw new Error('Unexpected simple dispatch');
      },
      stream: (_target, context, options) => {
        report('admitted');
        return send(context, options as Parameters<typeof stream>[2]);
      },
    },
  });
  await runner.attached;
  report('attached');
  return async (command: string) => {
    if (command === 'close') {
      controller.abort();
      client.dispose();
      await tick();
    }
  };
}
const handle = await (role === 'container' ? container() : role === 'sdk' ? sdk() : host());
process.on('message', async (command: string) => {
  if (command === 'positive' || command === 'empty') {
    // A resizable backing store commits fresh pages instead of recycling the previous upload's malloc arena.
    const size = command === 'positive' ? 16 * 1024 ** 2 : 0;
    const data = new Uint8Array(Reflect.construct(ArrayBuffer, [size, { maxByteLength: 32 * 1024 ** 2 }]));
    const until = performance.now() + 80;
    while (performance.now() < until) data.fill(1);
    report(command, data.length);
  } else if (command === 'before' || command === 'after') {
    await collect();
    report(command);
  } else {
    await handle(command);
    if (command === 'close') process.disconnect?.();
  }
});
