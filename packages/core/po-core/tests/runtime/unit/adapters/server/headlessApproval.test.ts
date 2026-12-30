import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_APPROVAL_CONTRACT,
  type PoApprovalExecutor,
  type PoApprovalRequest,
} from '../../../../../src/exports/approval';
import {
  PoHeadlessHost,
  type PoHeadlessTool,
  type PoHeadlessExecutionContext,
} from '../../../../../src/exports/headless';
import type { LoadedServerPackage } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';
import { headlessPlugin } from '../../../../support/effectPlugin';

const declaration: LoadedServerPackage['declaration'] = {
  packageName: '@test/approval',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: true,
  owners: [{ preset: 'development', layer: 'default' }],
};

/** A host with one `human` tool that counts its side effects, and an approval service that records and keeps executors. */
async function setup(
  presence: Partial<
    Pick<PoHeadlessExecutionContext, 'caller' | 'interaction' | 'sessionContext' | 'isTrustedAssistantSession'>
  > = {},
  requirement: 'ask' | 'human' = 'human',
) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const requests: PoApprovalRequest[] = [];
  const mintHookGrant = vi.fn(async () => {});
  const executors = new Map<string, PoApprovalExecutor>();
  await root.bind(PO_APPROVAL_CONTRACT, {
    mintHookGrant,
    submit: async (request: PoApprovalRequest) => {
      requests.push(request);
      return { id: 'a1' };
    },
    registerExecutor: (kind: string, run: PoApprovalExecutor) => {
      executors.set(kind, run);
      return () => {
        executors.delete(kind);
      };
    },
  });
  let applied: readonly PoHeadlessTool[] = [];
  const host = new HeadlessHost(root, {
    candidates: [declaration],
    selection: { preset: 'development', activeLayers: [], domains: [] },
    context: (selection) => ({ selection, sessionId: 'session-1', ...presence }) as never,
    applyTools: (tools) => {
      applied = tools;
    },
    applyResources: () => undefined,
  });
  const sideEffects = vi.fn<(parameters: unknown, toolCallId: string) => void>();
  const executions: PoHeadlessExecutionContext[] = [];
  await root.bind(PoHeadlessHost, host);
  const plugin = headlessPlugin(declaration.packageName, (service) => {
    service.registerTool({
      name: 'send',
      description: 'Sends.',
      parameters: Type.Object({ to: Type.String() }),
      approval: {
        requirement,
        describe: (input) => ({ title: 'Send', summary: `to ${(input as { to: string }).to}` }),
      },
      execute: async (toolCallId, parameters, _signal, _update, execution) => {
        executions.push(execution);
        sideEffects(parameters, toolCallId);
        return { content: [{ type: 'text', text: 'sent' }] };
      },
    });
  });
  await root.install([{ declaration, plugin }]);
  host.setAvailableSources([declaration.packageName]);
  await host.select({});
  const call = (options: Partial<PoHeadlessExecutionContext> & { signal?: AbortSignal } = {}) =>
    applied
      .find((tool) => tool.name === 'send')!
      .execute('call-1', { to: 'ann' }, options.signal, undefined, {
        ...options,
        caller: options.caller ?? 'main',
      } as never);
  const runApproved = () =>
    executors.get('tool')!(
      { approvalId: 'a1', operation: { kind: 'tool', name: 'send' }, input: requests[0]!.input },
      new AbortController().signal,
    );
  return { root, host, mintHookGrant, requests, executors, sideEffects, executions, call, runApproved };
}

describe('direct tool approval', () => {
  it('caps Live grants to the original deadline and rejects late minting without retry instructions', async () => {
    const { root, executors, mintHookGrant } = await setup();
    try {
      const name = 'live_desktop.high_impact_act';
      const run = (liveExpiresAt: number) =>
        executors.get('grant')!(
          {
            approvalId: 'a1',
            operation: { kind: 'grant', name },
            input: {
              formatVersion: 2,
              settlementOwner: 'live-router',
              liveFenceId: 'f',
              liveExpiresAt,
              grant: { sessionId: 'session-1', owner: 'desktop', operationName: name, pin: 'p' },
            },
          },
          new AbortController().signal,
        );
      const deadline = Date.now() + 30_000;
      expect(JSON.stringify(await run(deadline))).not.toContain('repeat');
      expect(mintHookGrant).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: deadline }));
      await expect(run(Date.now())).rejects.toThrow('expired');
      expect(mintHookGrant).toHaveBeenCalledTimes(1);
    } finally {
      await root.dispose();
    }
  });
  it.each(['ask', 'human'] as const)(
    'uses current host trusted assistant state only for %s admission',
    async (requirement) => {
      let trusted = true;
      const isTrustedAssistantSession = vi.fn(async () => trusted);
      const test = await setup({ interaction: 'interactive', isTrustedAssistantSession }, requirement);
      try {
        await test.call();
        expect(test.requests).toHaveLength(requirement === 'human' ? 1 : 0);
        expect(test.sideEffects).toHaveBeenCalledTimes(requirement === 'human' ? 0 : 1);
        if (requirement === 'ask') {
          expect(test.executions[0]?.interaction).toBe('interactive');
          trusted = false;
          await test.call({ isTrustedAssistantSession: async () => true });
          expect(test.requests).toHaveLength(1);
          expect(test.sideEffects).toHaveBeenCalledTimes(1);
          expect(isTrustedAssistantSession).toHaveBeenCalledTimes(2);
        } else expect(isTrustedAssistantSession).not.toHaveBeenCalled();
      } finally {
        await test.root.dispose();
      }
    },
  );

  it('routes ask to unattended through isTrustedAssistantSession and keeps ordinary sessions interactive', async () => {
    for (const trusted of [false, true]) {
      const test = await setup({ interaction: 'interactive', isTrustedAssistantSession: async () => trusted }, 'ask');
      try {
        await test.call();
        // An ordinary session takes the interactive ask path (a pending approval), never the unattended one.
        if (trusted) expect(test.executions[0]?.interaction).toBe('interactive');
        expect(test.sideEffects).toHaveBeenCalledTimes(trusted ? 1 : 0);
        expect(test.requests).toHaveLength(trusted ? 0 : 1);
      } finally {
        await test.root.dispose();
      }
    }
  });

  it('does not trust an assistant reader supplied by the caller', async () => {
    const test = await setup({ interaction: 'interactive' }, 'ask');
    try {
      await test.call({ isTrustedAssistantSession: async () => true });
      expect(test.requests).toHaveLength(1);
      expect(test.sideEffects).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });
  it('returns a pending receipt at once, with a bounded description and no side effect', async () => {
    const { root, requests, sideEffects, call } = await setup();
    try {
      const result = await call();
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Nothing ran yet') });
      expect(result.details).toEqual({ approvalId: 'a1' });
      expect(requests[0]).toMatchObject({
        sessionId: 'session-1',
        toolCallId: 'call-1',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'human',
        description: { title: 'Send', summary: 'to ann' },
        input: { to: 'ann' },
      });
      expect(sideEffects).not.toHaveBeenCalled();
    } finally {
      await root.dispose();
    }
  });

  it('runs the saved call once through the tool executor', async () => {
    const { root, sideEffects, call, runApproved } = await setup();
    try {
      await call();
      await expect(runApproved()).resolves.toMatchObject({ content: [{ text: 'sent' }] });
      expect(sideEffects).toHaveBeenCalledTimes(1);
      expect(sideEffects).toHaveBeenCalledWith({ to: 'ann' }, 'approval:a1');
    } finally {
      await root.dispose();
    }
  });

  it('records nothing when the call is already aborted', async () => {
    const { root, requests, sideEffects, call } = await setup();
    try {
      await expect(call({ signal: AbortSignal.abort() })).rejects.toThrow('Nothing ran');
      expect(requests).toHaveLength(0);
      expect(sideEffects).not.toHaveBeenCalled();
    } finally {
      await root.dispose();
    }
  });

  it('never runs an approved call whose tool left the surface', async () => {
    const { root, host, sideEffects, call, runApproved } = await setup();
    try {
      await call();
      await host.changeSelection({ axis: 'preset', preset: 'disabled' });
      await expect(runApproved()).rejects.toThrow('no longer active');
      expect(sideEffects).not.toHaveBeenCalled();
    } finally {
      await root.dispose();
    }
  });

  it.each([
    { interaction: 'unattended' as const },
    { sessionContext: { interaction: 'unattended' } as PoHeadlessExecutionContext['sessionContext'] },
  ])('queues foreground approval from a trusted unattended session: %j', async (presence) => {
    const { root, requests, sideEffects, call, runApproved } = await setup(presence);
    try {
      const result = await call();
      expect(result.isError).not.toBe(true);
      expect(result.details).toEqual({ approvalId: 'a1' });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.sessionId).toBe('session-1');
      expect(sideEffects).not.toHaveBeenCalled();
      await expect(runApproved()).resolves.toMatchObject({ content: [{ text: 'sent' }] });
      expect(sideEffects).toHaveBeenCalledExactlyOnceWith({ to: 'ann' }, 'approval:a1');
    } finally {
      await root.dispose();
    }
  });

  it('cannot elevate a trusted child context with a main caller', async () => {
    const { root, requests, sideEffects, call } = await setup({ caller: 'child' });
    try {
      await expect(call({ caller: 'main' })).rejects.toThrow('needs a person');
      expect(requests).toHaveLength(0);
      expect(sideEffects).not.toHaveBeenCalled();
    } finally {
      await root.dispose();
    }
  });

  it('refuses a human tool for a subagent without asking anyone', async () => {
    const { root, requests, sideEffects, call } = await setup();
    try {
      await expect(call({ caller: 'child' })).rejects.toThrow('needs a person');
      expect(requests).toHaveLength(0);
      expect(sideEffects).not.toHaveBeenCalled();
    } finally {
      await root.dispose();
    }
  });

  it('withdraws its executor when the host closes', async () => {
    const { root, executors } = await setup();
    expect(executors.has('tool')).toBe(true);
    await root.dispose();
    expect(executors.has('tool')).toBe(false);
  });
});
