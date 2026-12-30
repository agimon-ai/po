import { MemoryStorage } from '@agimon-ai/po-agent';
import type { PoChildSessionRequest } from '@agimon-ai/po-core/childSession';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { createRemoteChildSessionServiceProvider } from '../src/composition/remoteChildSession';
import type {
  RemoteChild,
  RemoteChildConnector,
  RemoteChildInit,
  RemoteChildParentLink,
  RemoteChildRecord,
} from '../src/composition/remoteChildSessionTypes';

const model = {
  id: 'm',
  name: 'm',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65_536,
  maxTokens: 256,
} as Model<Api>;
const models = {
  getModels: () => [model],
  getModel: () => model,
  getAvailable: async () => [model],
  streamSimple: vi.fn(),
  getAuth: vi.fn(),
} as unknown as Models;

const tool = (name: string) => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  execute: vi.fn(async () => ({ content: [] })),
});

/** A parent offering a fake portable child-safe `design` namespace whose live state the test flips. */
function parentState() {
  const live = { mode: true, effect: true };
  const tools = [tool('exec'), tool('discover')] as never;
  const parentTools = () => ({
    tools,
    codeMode: { bounded: true, operations: [], members: live.mode ? ['design'] : [] },
    allows: () => true,
    bindChild: () => tools,
    childAllowsMember: (name: string) => live.mode && live.effect && name === 'design.metadata',
  });
  return { live, parentTools };
}

/** A durable-object style connector: the store outlives any one provider, as storage outlives an eviction. */
function connector(records: Map<string, RemoteChildRecord>) {
  const inits: RemoteChildInit[] = [];
  const links: RemoteChildParentLink[] = [];
  const child = {
    prompt: async () => 'done',
    steer: async () => undefined,
    abort: async () => undefined,
    readTranscriptPage: async () => ({ entries: [] }) as never,
    release: async () => undefined,
  } satisfies RemoteChild;
  const value: RemoteChildConnector = {
    async start(init, link) {
      inits.push(init);
      links.push(link);
      return child;
    },
    attach: () => child,
    store: {
      list: async () => [...records.values()],
      save: async (record) => void records.set(record.request.runId, structuredClone(record)),
    },
  };
  return { value, inits, links };
}

const request: PoChildSessionRequest = {
  runId: 'run-design',
  parentSessionId: 'parent',
  scope: { rootSessionId: 'parent', scopeKey: 'test' },
  source: { kind: 'fresh' },
  agent: 'reader',
  task: 'inspect',
  cwd: '/workspace',
  tools: ['exec', 'discover'],
  requireCodeMode: true,
  environment: {},
};

async function provider(parentTools: () => never, transport: RemoteChildConnector) {
  const runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/workspace',
    durableStorage: new MemoryStorage(),
    models,
    model,
    compaction: { enabled: false },
  });
  return {
    runtime,
    provider: createRemoteChildSessionServiceProvider({ runtime, cwd: '/workspace', parentTools }, transport),
  };
}

describe('remote child declarative members', () => {
  it('offers a child-safe member, revokes it live, and keeps it across eviction', async () => {
    const { live, parentTools } = parentState();
    const records = new Map<string, RemoteChildRecord>();
    const first = connector(records);
    const one = await provider(parentTools as never, first.value);
    await one.provider.get().start(request);
    expect(first.inits[0]).toMatchObject({ codeModeOperations: [], codeModeMembers: ['design'] });
    expect(first.inits[0]!.effects).toEqual(['read', 'session', 'write']);
    const link = first.links[0]!;
    await expect(link.allowsMember!('design.metadata')).resolves.toBe(true);
    await expect(link.allowsMember!('design.restart')).resolves.toBe(false);
    await expect(link.allowsMember!('lint.check')).resolves.toBe(false);
    live.mode = false;
    await expect(link.allowsMember!('design.metadata')).resolves.toBe(false);
    live.mode = true;
    live.effect = false;
    await expect(link.allowsMember!('design.metadata')).resolves.toBe(false);
    live.effect = true;
    await one.provider.close();
    await one.runtime.dispose();

    // A rebuilt parent restores the run from storage and wires a fresh live link.
    const second = connector(records);
    const two = await provider(parentTools as never, second.value);
    await two.provider.get().start(request);
    await expect(second.links[0]!.allowsMember!('design.metadata')).resolves.toBe(true);
    live.mode = false;
    await expect(second.links[0]!.allowsMember!('design.metadata')).resolves.toBe(false);
    await two.provider.close();
    await two.runtime.dispose();
  });

  it('offers no members when the parent offers none', async () => {
    const records = new Map<string, RemoteChildRecord>();
    const transport = connector(records);
    const tools = [tool('exec'), tool('discover')] as never;
    const parentTools = () => ({
      tools,
      codeMode: { bounded: true, operations: [] },
      allows: () => true,
      bindChild: () => tools,
    });
    const { runtime, provider: service } = await provider(parentTools as never, transport.value);
    await service.get().start(request);
    expect(transport.inits[0]).not.toHaveProperty('codeModeMembers');
    await expect(transport.links[0]!.allowsMember!('design.metadata')).resolves.toBe(false);
    await service.close();
    await runtime.dispose();
  });
});
