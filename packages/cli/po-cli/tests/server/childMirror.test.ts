import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDirectHarnessRuntime, createHeadlessChildSessionService } from '@agimon-ai/po-core/server';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import { createExecutionSource } from '@agimon-ai/po-network';
import {
  createAssistantMessageEventStream,
  type Api,
  type Model,
  type AssistantMessage,
  type Models,
} from '@earendil-works/pi-ai';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { it, expect, vi } from 'vitest';

import type { NodeChildPolicy } from '../../src/builders/server/childMirror';
import { nodeExecutionDispatcher } from '../../src/builders/server/executionDestination';
import { nodeExecutionSource } from '../../src/builders/server/executionSource';
import { childMirrorRelay } from './childMirrorRelay';
import { testPlacementDatabase } from './testPlacementDatabase';

it('places an isolated parent-owned child over the Node relay, recovers lost receipts, fences parent cancellation and keeps quota across restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'po-node-mirror-'));
  const platform = (name: string) =>
    createNodePlatform({
      homeDirectory: home,
      sessionsRoot: join(home, name),
      historyOwnership: createHistoryOwnership(),
    });
  const sourceHost = platform('parent');
  const database = (name: string) => testPlacementDatabase(join(home, name + '.sqlite'));
  let sourceDb = await database('source');
  let db = await database('destination');
  const model: Model<Api> = {
    id: 'child',
    api: 'test-api',
    provider: 'test',
    name: 'child',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 256,
  };
  const message: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    model: model.id,
    provider: model.provider,
    timestamp: Date.now(),
    content: [{ type: 'text', text: 'answer' }],
    stopReason: 'stop',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
  };
  let hold = false;
  const streamSimple = vi.fn<Models['streamSimple']>((_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message });
    if (hold)
      options?.signal?.addEventListener(
        'abort',
        () => {
          stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } });
          stream.end();
        },
        { once: true },
      );
    else {
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
    }
    return stream;
  });
  const models = {
    getModels: () => [model],
    getModel: () => model,
    getAvailable: async () => [model],
    getAuth: vi.fn(),
    streamSimple,
  } as unknown as Models;
  const destination = { hostId: 'destination', networkId: 'mesh' };
  const owner = { issuer: 'issuer', subject: 'owner' };
  const caller = {
    principal: owner,
    org: 'mesh',
    device: { keyId: 'key' },
    via: { callingHostId: 'source', grantId: 'grant' },
  };
  const parent = { sessionId: 'parent', workspaceId: 'w', networkId: 'mesh', hostId: 'source' };
  const binding = { parent, caller, destination, delegationId: 'delegated', parentGeneration: 3 };
  const start = vi.fn(async () => {
    throw new Error('Independent launch');
  });
  const authorize = vi.fn(async () => true);
  let revoked = new AbortController();
  let policyRevision = 'approved-1';
  const destinationApproval = vi.fn(async () => true);
  const target = () => {
    const runtime = { model, models };
    const childParent: NodeChildPolicy = {
      privateRoot: join(home, 'isolated'),
      startsPerHour: 3,
      approved: async (id) =>
        id === binding.delegationId
          ? {
              binding,
              policyRevision,
              runtime,
              authorize,
              revoked: revoked.signal,
              exportAnswer: (answer) => 'shared: ' + answer,
            }
          : undefined,
    };
    return nodeExecutionDispatcher({
      childParent,
      database: async () => db,
      owner: () => owner,
      signal: new AbortController().signal,
      capacity: () => true,
      recorded: () => false,
      prompt: start,
      mount: () => ({
        sessionId: 'approver',
        current: () => true,
        start,
        approvals: {
          submit: async () => ({ id: 'approved' }),
          registerExecutor: () => () => {},
          checkHookGrants: async () => [true],
          commitHookGrants: destinationApproval,
        },
      }),
    });
  };
  let dispatch = target();
  const deliver = vi.fn((request: Request) => dispatch(request, caller, destination, 'w', async () => true));
  const relay = childMirrorRelay(deliver);
  const runtime = await createDirectHarnessRuntime({
    platform: sourceHost,
    cwd: home,
    sessionId: parent.sessionId,
    models,
    model,
  });
  const self = { hostId: parent.hostId, owner, enrollmentGeneration: 1 };
  const peer = { hostId: destination.hostId, owner, enrollmentGeneration: 1 };
  const grant = {
    ...owner,
    grantId: caller.via.grantId,
    deviceKeyId: caller.device.keyId,
    networkId: parent.networkId,
    callingHostId: self.hostId,
    targetHostId: peer.hostId,
    workspaceId: 'w',
    redelegable: false,
    notBefore: 0,
    expiresAt: Date.now() + 60000,
    operations: ['execution.probe', 'execution.admit', 'execution.read', 'execution.observe', 'execution.control'],
    constraints: { package: '@agimon-ai/po-network', sessionId: parent.sessionId, parentGeneration: 3 },
  };
  await sourceDb.raw.run(
    `INSERT INTO ${sourceDb.federation.prefix}_work(work_id,grant_json,paused) VALUES (?,?,0)`,
    'work',
    JSON.stringify({ payload: grant }),
  );
  const submit = vi.fn(async () => ({ id: 'source-approved' }));
  const sourceApprovals = {
    submit,
    registerExecutor: () => () => {},
    checkHookGrants: async () => [true],
    commitHookGrants: async () => true,
  };
  const source = async () => {
    const request = await relay.connect();
    const policy = await nodeExecutionSource(parent, {
      database: sourceDb.federation,
      placement: sourceDb,
      networkId: parent.networkId,
      coordinator: () => false,
      current: () => true,
      enabled: () => true,
      discoveryEnabled: () => false,
      membership: { self: () => self, roster: async () => ({ hosts: [self, peer], expiresAt: Date.now() + 60000 }) },
      approvals: () => sourceApprovals,
      delegation: {
        database: sourceDb,
        parentGeneration: 3,
        authority: 'parent',
        authorize: async () => true,
        candidates: async () => [destination],
        workId: async () => 'work',
      },
    });
    if (!policy) throw new Error('No scoped delegation');
    return createHeadlessChildSessionService({
      cwd: home,
      runtime,
      remoteChild: await createExecutionSource(parent, policy, ({ operation, body }) => request(operation, body)),
    });
  };
  let service = await source();
  const input = {
    attemptId: 'first',
    delegationId: 'delegated',
    workspaceId: 'w',
    placement: { mode: 'auto' } as const,
    prompt: 'review private-canary',
  };
  async function checkQuota(attemptId: string) {
    const submitted = submit.mock.calls.length;
    expect(await service.remote!.start({ ...input, attemptId })).toMatchObject({ reason: 'incompatible' });
    expect(submit).toHaveBeenCalledTimes(submitted);
    const response = await dispatch(
      new Request('https://destination/api/network/workspaces/w/execution/admit', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: parent.sessionId,
          parentGeneration: 3,
          input: { ...input, attemptId, parentGeneration: 3, kind: 'child' },
        }),
      }),
      caller,
      destination,
      'w',
      async () => true,
    );
    expect(await response.json()).toMatchObject({ reason: 'quota' });
  }
  async function restart() {
    await service.close();
    relay.close();
    await dispatch.close();
    await db.close();
    await sourceDb.close();
    sourceDb = await database('source');
    db = await database('destination');
    dispatch = target();
    service = await source();
  }
  try {
    authorize.mockResolvedValue(false);
    expect(await service.remote!.start({ ...input, attemptId: 'unauthorized' })).toMatchObject({
      reason: 'incompatible',
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await readdir(home)).not.toContain('isolated');
    expect(await db.raw.get(`SELECT 1 FROM ${db.prefix}_controls`)).toBeUndefined();
    authorize.mockResolvedValue(true);
    // The destination cannot swap to a newly provisioned policy while spending the old approval.
    destinationApproval.mockImplementationOnce(async () => {
      policyRevision = 'approved-2';
      return true;
    });
    const changed = await dispatch(
      new Request('https://destination/api/network/workspaces/w/execution/admit', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: parent.sessionId,
          parentGeneration: 3,
          input: { ...input, attemptId: 'changed-policy', kind: 'child', parentGeneration: 3 },
        }),
      }),
      caller,
      destination,
      'w',
      async () => true,
    );
    expect(await changed.json()).toMatchObject({ state: 'rejected', reason: 'denied' });
    expect(await readdir(home)).not.toContain('isolated');
    expect(await service.remote!.start(input)).toEqual({ state: 'pending', attemptId: 'first' });
    expect(relay.lost()).toBe(true);
    // The provider being invoked is not settlement. Restart after the durable lane release, without
    // letting the source recover its lost receipt until both adapters have been reopened.
    await vi.waitFor(
      async () => {
        expect(
          await db.raw.get(
            `SELECT 1 AS done FROM ${db.prefix}_controls WHERE scope LIKE 'child-starts:%' AND applied=1`,
          ),
        ).toEqual({ done: 1 });
      },
      { timeout: 5000 },
    );
    expect(streamSimple).toHaveBeenCalledTimes(1);
    expect(await readdir(join(home, 'isolated'))).toEqual([expect.stringMatching(/^mirror-[A-Za-z0-9_-]+$/)]);
    expect(getCurrentTools(streamSimple.mock.calls[0]![1].messages)).toEqual([]);
    await restart();
    const receipt = await service.remote!.read('first');
    expect(receipt).toMatchObject({
      state: 'registered',
      generation: 3,
      ref: { kind: 'child', target: { ...destination, sessionId: expect.stringMatching(/^remote-/) } },
    });
    expect(await service.remote!.start(input)).toEqual(receipt);
    expect(await service.remote!.start({ ...input, prompt: 'changed' })).toMatchObject({ reason: 'conflict' });
    expect(await service.remote!.observe({ attemptId: 'first' })).toMatchObject({
      events: ['completed'],
      snapshot: JSON.stringify({ state: 'completed', answer: 'shared: answer' }),
    });
    expect(await service.remote!.acknowledge('first', undefined, 'completed')).toBe(true);
    expect(streamSimple).toHaveBeenCalledTimes(1);
    hold = true;
    expect(await service.remote!.start({ ...input, attemptId: 'second' })).toMatchObject({ state: 'registered' });
    await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(2));
    await restart();
    await checkQuota('busy');
    expect(await service.remote!.observe({ attemptId: 'second' })).toMatchObject({ events: ['running'] });
    await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(3));
    expect(await service.remote!.cancel('second')).toMatchObject({ state: 'registered' });
    expect(await service.remote!.observe({ attemptId: 'second' })).toMatchObject({ events: ['stopped'] });
    await restart();
    expect(await service.remote!.observe({ attemptId: 'first' })).toMatchObject({ events: [], previous: 'completed' });
    expect(await service.remote!.start({ ...input, attemptId: 'third' })).toMatchObject({ state: 'registered' });
    await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledTimes(4));
    await restart();
    expect(await service.remote!.cancel('third')).toMatchObject({ state: 'registered' });
    expect(await service.remote!.observe({ attemptId: 'third' })).toMatchObject({ events: ['stopped'] });
    expect(streamSimple).toHaveBeenCalledTimes(4);
    await checkQuota('over-quota');
    expect(start).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalled();
    expect(JSON.stringify(submit.mock.calls)).not.toContain('private-canary');
    revoked.abort();
    await restart();
    revoked = new AbortController();
    deliver.mockClear();
    await expect(service.remote!.observe({ attemptId: 'first' })).rejects.toThrow('Remote child unavailable');
    expect(deliver.mock.lastCall?.[0].url).toMatch(/execution\/observe$/);
    expect(await deliver.mock.results.at(-1)?.value).toMatchObject({ status: 403 });
    expect(relay.wire.join('')).not.toContain('private-canary');
    expect(relay.wire.join('')).not.toContain('shared: answer');
    await sourceDb.raw.run(`UPDATE ${sourceDb.federation.prefix}_work SET paused=1`);
    const frames = relay.wire.length;
    expect(await service.remote!.read('first')).toBeUndefined();
    expect(relay.wire).toHaveLength(frames);
  } finally {
    await service.close();
    await runtime.dispose();
    relay.close();
    await dispatch.close();
    await sourceDb.close();
    await db.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
