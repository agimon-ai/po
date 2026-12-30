import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { Api, Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { deliveryActorKey } from '../../../../../src/services/durableQueue/receiptIdentity';
import { createHeadlessSessionHost } from '../../../../../src/systems/main/adapters/headlessSessionHost';

bindGenerationContext(createNodePlatform().asyncContext);
const model: Model<Api> = {
  id: 'test-model',
  name: 'Test model',
  provider: 'test-provider',
  api: 'test-api',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const actor = { kind: 'host' } as const;
const request = {
  clientRequestId: 'opening',
  actorKey: deliveryActorKey({ kind: 'host_owner', hostId: 'verified' })!,
  permitted: () => true,
  executionPermitted: () => true,
};

it.each(['failure', 'stop', 'revoked'])(
  'persists opening admission before Stage 2 and prevents replay after %s',
  async (scenario) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-opening-'));
    const send = vi.fn(() => {
      throw new Error('unexpected provider send');
    });
    vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      getModel: () => model,
      getModels: () => [model],
      getAvailable: async () => [model],
      getAvailableSnapshot: () => [model],
      hasConfiguredAuth: () => true,
      complete: send,
      streamSimple: send,
      registerProvider: vi.fn(),
    } as unknown as ModelRuntime);
    const platform = createNodePlatform({ sessionsRoot: path.join(cwd, 'sessions') });
    const parent = await PoServerScope.open('host');
    await parent.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
    function gate<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      return { promise, resolve, reject };
    }
    const entered = gate<void>();
    const release = gate<readonly string[]>();
    async function open(resume: boolean) {
      const scope = await PoServerScope.open('session', parent);
      const host = await createHeadlessSessionHost({
        platform,
        cwd,
        repoRoot: cwd,
        sessionId: 'opening',
        sessionName: 'Opening',
        resume,
        environment: {},
        candidates: [],
        modelSettings: { default: 'test-provider/test-model' },
        mcpPlugins: [],
        piExtensions: false,
        selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
        requiredServerPackages: async () => {
          entered.resolve();
          return resume ? [] : release.promise;
        },
      });
      await host.preparePackages(scope);
      return {
        host,
        async close() {
          await host.dispose();
          await scope.dispose();
        },
      };
    }
    try {
      const first = await open(false);
      const activation = first.host.activatePackages([]);
      let id: string;
      try {
        await entered.promise;
        const admission = await first.host.prepareAdmission!(() => true);
        expect(admission).toBeDefined();
        let authorized = true;
        const accepted = await admission!.submit('hello', actor, { ...request, executionPermitted: () => authorized });
        id = accepted.receipt!.requestId;
        await expect(first.host.prepareAdmission!(() => true)).resolves.toBeUndefined();
        expect(accepted.ordinaryReceipt).toMatchObject({
          status: 'admitted',
          receiptId: accepted.receipt!.submissionId,
        });
        await expect(admission!.lookup(request.clientRequestId, request.actorKey)).resolves.toEqual(
          accepted.ordinaryReceipt,
        );
        expect(send).not.toHaveBeenCalled();
        if (scenario === 'revoked') {
          authorized = false;
          release.resolve([]);
          await activation;
          await expect(accepted.settled).rejects.toThrow();
        } else if (scenario === 'stop') {
          await first.host.runtime.abort();
          release.resolve([]);
          await activation;
        } else {
          release.reject(new Error('activation failed'));
          await expect(activation).rejects.toThrow('activation failed');
        }
      } finally {
        release.resolve([]);
        await Promise.allSettled([activation]);
        await first.close();
      }
      const next = await open(true);
      try {
        const admission = await next.host.prepareAdmission!(() => true);
        const { runtime } = next.host;
        const record = await runtime.harness.commit(
          (tx) => tx.submissionByRequest(runtime.lane.id, id),
          BACKGROUND_CONTEXT,
        );
        expect(record).toMatchObject({
          status: 'unanswered',
          ...(scenario === 'revoked' ? {} : { reason: scenario === 'stop' ? 'aborted' : 'context_preparation_failed' }),
        });
        await expect(runtime.lookupPromptReceipt!(request.clientRequestId, request.actorKey)).resolves.toMatchObject({
          status: 'admitted',
          receiptId: String(record!.id),
        });
        if (scenario === 'stop') expect(admission).toBeUndefined();
        else await expect(admission!.submit('hello', actor, request)).rejects.toThrow('already admitted');
        await next.host.activatePackages([]);
      } finally {
        await next.close();
      }
      expect(send).not.toHaveBeenCalled();
    } finally {
      await parent.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);
