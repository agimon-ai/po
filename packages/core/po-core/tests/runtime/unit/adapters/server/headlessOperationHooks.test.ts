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
  PoHeadlessPromptAdmissionError,
  type PoHeadlessHook,
  type PoHeadlessTool,
  type PoHeadlessToolRestriction,
} from '../../../../../src/exports/headless';
import type { LoadedServerPackage } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import {
  PO_OPERATION_HOOK_DECLARATIONS,
  PO_OPERATION_REVIEWERS_CONTRACT,
  type PoOperationAfterEvent,
  type PoOperationBeforeEvent,
} from '../../../../../src/schemas/operationHook';
import type { PoReviewService } from '../../../../../src/schemas/review';
import { thrownToolFailure } from '../../../../../src/server/directHarnessRuntime';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';
import { headlessPlugin } from '../../../../support/effectPlugin';

const declaration: LoadedServerPackage['declaration'] = {
  packageName: '@test/operation',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: true,
  owners: [{ preset: 'development', layer: 'default' }],
};

const lint = { sessionId: 'session-1', review: vi.fn() };

/** A host with one plain `send` tool, the given operation hooks, an approval service that keeps executors, and lint. */
async function setup(
  hooks: readonly PoHeadlessHook[],
  options: {
    approval?: 'human';
    resolve?: (args: readonly unknown[]) => readonly unknown[];
    waitForDecision?: true;
    review?: PoReviewService;
    restriction?: PoHeadlessToolRestriction;
  } = {},
) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const requests: PoApprovalRequest[] = [];
  const executors = new Map<string, PoApprovalExecutor>();
  await root.bind(PO_APPROVAL_CONTRACT, {
    submit: async (request: PoApprovalRequest) => {
      requests.push(request);
      return { id: `a${requests.length}` };
    },
    registerExecutor: (kind: string, run: PoApprovalExecutor) => {
      executors.set(kind, run);
      return () => {
        executors.delete(kind);
      };
    },
  });
  await root.bind(PO_OPERATION_REVIEWERS_CONTRACT, { lint, ...(options.review ? { review: options.review } : {}) });
  const errors: unknown[] = [];
  const notices: string[] = [];
  const timings: Array<{ event: string; owner: string; durationMs: number; tailDrainMs?: number; failed: boolean }> =
    [];
  let applied: readonly PoHeadlessTool[] = [];
  const host = new HeadlessHost(root, {
    candidates: [declaration],
    selection: { preset: 'development', activeLayers: [], domains: [] },
    context: (selection) =>
      ({
        selection,
        sessionId: 'session-1',
        session: { appendCustomEntry: vi.fn(async () => 'entry-1') },
      }) as never,
    applyTools: (tools) => {
      applied = tools;
    },
    applyResources: () => undefined,
    onError: (error) => errors.push(error),
    onHookTiming: (timing) => {
      timings.push(timing);
    },
    showSettlementHook(name) {
      notices.push(name);
      return () => notices.push('released');
    },
  });
  const sideEffects = vi.fn<(parameters: unknown) => void>();
  await root.bind(PoHeadlessHost, host);
  const plugin = headlessPlugin(declaration.packageName, (service) => {
    service.registerTool({
      name: 'send',
      description: 'Sends.',
      parameters: Type.Object({ to: Type.String() }),
      ...(options.approval
        ? {
            approval: {
              requirement: options.approval,
              describe: () => ({ title: 'Send', summary: 'send' }),
              ...(options.resolve ? { resolve: options.resolve } : {}),
              ...(options.waitForDecision ? { waitForDecision: options.waitForDecision } : {}),
            },
          }
        : {}),
      execute: async (_id, parameters) => {
        sideEffects(parameters);
        return { content: [{ type: 'text', text: `sent ${parameters.to}` }] };
      },
    });
    for (const hook of hooks) service.registerHook(hook);
    if (options.restriction) service.registerToolRestriction(options.restriction);
  });
  await root.install([{ declaration, plugin }]);
  host.setAvailableSources([declaration.packageName]);
  await host.select({});
  const call = (caller: 'main' | 'child' = 'main', signal?: AbortSignal) =>
    applied
      .find((tool) => tool.name === 'send')!
      .execute('call-1', { to: 'ann' }, signal, undefined, {
        caller,
      } as never);
  const approve = (index: number) => {
    const request = requests[index]!;
    return executors.get(request.operation.kind)!(
      { approvalId: `a${index + 1}`, operation: request.operation, input: request.input },
      new AbortController().signal,
    );
  };
  return { root, host, requests, executors, sideEffects, errors, notices, timings, call, approve };
}

const ask = (pin: string): PoHeadlessHook => ({
  event: 'operation_before',
  handle: () => ({
    approval: { requirement: 'human', pin, describe: () => ({ title: 'Check', summary: pin }) },
  }),
});

describe('resolved lifecycle order', () => {
  it('joins independent observers before dependents even after a failure', async () => {
    const calls: string[] = [];
    const test = await setup([
      {
        event: 'agent_settled',
        name: 'last',
        concurrent: true,
        after: ['slow', 'absent'],
        handle: () => calls.push('last'),
      },
      {
        event: 'agent_settled',
        name: 'other',
        concurrent: true,
        before: ['last'],
        handle: async () => {
          calls.push('other');
          await Promise.resolve();
          calls.push('done');
          throw new Error('observer');
        },
      },
      { event: 'agent_settled', name: 'slow', concurrent: true, handle: () => calls.push('slow') },
    ]);
    try {
      await test.host.dispatchHook('agent_settled', {});
      expect(calls).toEqual(['other', 'slow', 'done', 'last']);
      expect(test.errors).toHaveLength(1);
      expect(test.host.inspectLifecycle().hooks.map((h) => h.name)).toEqual(['other', 'slow', 'last']);
    } finally {
      await test.root.dispose();
    }
  });
  it('keeps a cycle serial and preserves edges out of it', async () => {
    const calls: string[] = [];
    const test = await setup(
      ['last', 'first', 'second'].map((name) => ({
        event: 'agent_end' as const,
        name,
        after: [name === 'first' ? 'second' : 'first'],
        concurrent: true,
        handle: async () => {
          await Promise.resolve();
          calls.push(name);
        },
      })),
    );
    try {
      await test.host.dispatchHook('agent_end', {});
      expect(calls).toEqual(['first', 'second', 'last']);
      expect(test.errors.some((error) => String(error).includes('cycle'))).toBe(true);
    } finally {
      await test.root.dispose();
    }
  });
  it('never runs a later decision speculatively', async () => {
    const later = vi.fn();
    const test = await setup([
      { event: 'tool_call', name: 'later', concurrent: true, after: ['deny'], handle: later },
      { event: 'tool_call', name: 'deny', concurrent: true, handle: () => ({ block: { reason: 'blocked' } }) },
    ]);
    try {
      await test.host.dispatchHook('tool_call', {});
      expect(later).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });
});

describe('operation hooks on direct tools and code mode', () => {
  it.each(['agent_end', 'agent_settled'] as const)('clears %s activity on cancellation', async (event) => {
    const controller = new AbortController();
    const test = await setup([
      {
        event,
        name: 'review',
        handle: () => controller.abort(new Error('cancel review')),
      },
    ]);
    try {
      await expect(test.host.dispatchHook(event, {}, controller.signal)).rejects.toThrow('cancel review');
      expect(test.notices).toEqual(['review', 'released']);
    } finally {
      await test.root.dispose();
    }
  });
  it('inspects live hook order and measures only handlers actually invoked', async () => {
    let now = 0;
    const blocked = vi.fn();
    const failure = new Error('fixture failure');
    const test = await setup([
      {
        event: 'tool_call',
        name: 'reject-input',
        description: 'Rejects input before the tool runs.',
        when: { domains: ['inspect'] },
        handle() {
          now += 5;
          return { block: { reason: 'blocked' } };
        },
      },
      {
        event: 'operation_before',
        handle: () => {
          now += 2;
        },
      },
      { event: 'tool_call', handle: blocked },
      {
        event: 'operation_after',
        name: 'observe-operation',
        description: 'x'.repeat(241),
        handle: () => {
          now += 3;
        },
      },
      {
        event: 'agent_settled',
        name: 'review',
        handle: () => {
          now += 4;
          throw failure;
        },
      },
      {
        event: 'agent_settled',
        handle: () => {
          now += 1;
        },
      },
    ]);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      expect(test.host.inspectLifecycle().hooks.filter((hook) => hook.event === 'tool_call')).toHaveLength(1);
      await test.host.select({ preset: 'development', activeLayers: [], domains: ['inspect'] });
      const snapshot = test.host.inspectLifecycle();
      expect(snapshot.ready).toBe(true);
      expect(snapshot.hooks.map(({ event, order }) => [event, order])).toEqual([
        ['tool_call', 0],
        ['operation_before', 0],
        ['tool_call', 1],
        ['operation_after', 0],
        ['agent_settled', 0],
        ['agent_settled', 1],
      ]);
      expect(snapshot.hooks[0]).toMatchObject({
        source: '@test/operation',
        name: 'reject-input',
        description: 'Rejects input before the tool runs.',
      });
      expect(snapshot.hooks[1]).toMatchObject({ name: null, description: null });
      expect(snapshot.hooks[3]).toMatchObject({ name: 'observe-operation', description: 'x'.repeat(240) });
      expect(snapshot.hooks.every((hook) => hook.stats.calls === 0)).toBe(true);
      Object.assign(snapshot.hooks[0]!.when!, { domains: [] });
      Object.assign(snapshot.hooks[0]!.stats, { calls: 99 });
      expect(test.host.inspectLifecycle().hooks[0]?.when).toEqual({ domains: ['inspect'] });

      await test.host.dispatchHook('tool_call', {});
      await test.host.dispatchHook('agent_settled', {});
      expect(test.notices).toEqual(['review', 'released', declaration.packageName, 'released']);
      await test.host.runOperation(
        { operation: { kind: 'codemode', name: 'fixture.run' }, callId: 'inspect', caller: 'main', args: [] },
        async () => {
          now += 100;
        },
      );
      expect(blocked).not.toHaveBeenCalled();
      expect(test.errors).toEqual([failure]);
      expect(test.host.inspectLifecycle().hooks.map((hook) => hook.stats)).toEqual(
        [
          [1, 0, 5],
          [1, 0, 2],
          [0, 0, 0],
          [1, 0, 3],
          [1, 1, 4],
          [1, 0, 1],
        ].map(([calls, errors, ms]) => ({
          calls,
          errors,
          totalDurationMs: ms,
          maxDurationMs: ms,
          lastDurationMs: calls ? ms : null,
        })),
      );
      await test.host.select({ preset: 'development', activeLayers: [], domains: [] });
      await test.host.select({ preset: 'development', activeLayers: [], domains: ['inspect'] });
      expect(test.host.inspectLifecycle().hooks[0]?.stats.calls).toBe(1);
    } finally {
      clock.mockRestore();
      await test.root.dispose();
    }
    // The live host settles again without the withdrawn hooks; closing it ends that background selection.
    expect(test.host.inspectLifecycle()).toMatchObject({ hooks: [], activities: [] });
    await test.host.close();
    expect(test.host.inspectLifecycle()).toMatchObject({ ready: false, hooks: [], activities: [] });
  });
  it('preserves the stateful browser review and exact-draft approval contract', async () => {
    let failures = 0;
    let rejectedDraft: unknown;
    let pendingPin: unknown;
    const facts = { origin: 'https://example.test', path: '/thread', 'field.placeholder': 'Post your reply' };
    const rendered = vi.fn();
    const test = await setup([
      {
        event: 'operation_before',
        handle(event) {
          if (event.operation.name !== 'browser.fill' || failures < 4 || !event.args[0]) return;
          if (event.args[0] !== rejectedDraft) return { block: { reason: 'Repeat the rejected draft unchanged.' } };
          return {
            meta: { approvalPin: 'exact-target-and-draft' },
            approval: {
              requirement: 'human',
              pin: 'exact-target-and-draft',
              describe: () => ({ title: 'Approve draft', summary: 'The review rejected this draft four times.' }),
              heldMessage: (id) => `Waiting for draft approval ${id}. Nothing ran.`,
            },
          };
        },
      },
      {
        event: 'operation_after',
        async handle(event) {
          if (event.operation.name !== 'browser.fill' || !event.args[0]) return;
          if (event.outcome === 'pending') pendingPin = event.beforeMeta?.approvalPin;
          if (event.outcome !== 'executed') return;
          if (event.beforeMeta?.approvalPin === 'exact-target-and-draft') {
            failures = 0;
            return { notes: ['A person approved this exact draft.'] };
          }
          expect(event.lint).toBe(lint);
          expect(await event.recheck?.(false)).toBe(true);
          const capture = await event.capture?.();
          expect(capture?.facts).toEqual(event.facts);
          expect(capture?.content.text).toBe(event.args[0]);
          rejectedDraft = event.args[0];
          failures += 1;
          return { block: { reason: 'Review rejected the rendered draft.' } };
        },
      },
    ]);
    let call = 0;
    const fill = (draft: string) =>
      test.host.runOperation(
        {
          operation: { kind: 'codemode', name: 'browser.fill' },
          callId: `fill:${++call}`,
          caller: 'main',
          args: [draft],
          facts,
          recheck: async () => true,
          capture: async () => ({ facts, content: { text: draft } }),
        },
        async ([input]) => {
          rendered(input);
        },
      );
    try {
      for (const draft of ['one', 'two', 'three', 'four'])
        expect(await fill(draft)).toMatchObject({ status: 'executed', failure: 'Review rejected the rendered draft.' });
      await fill('');
      expect(failures).toBe(4);
      expect(await fill('revision')).toMatchObject({ status: 'blocked' });
      expect(await fill('four')).toMatchObject({
        status: 'pending',
        reason: 'Waiting for draft approval a1. Nothing ran.',
      });
      expect(pendingPin).toBe('exact-target-and-draft');
      expect(rendered.mock.calls).toEqual([['one'], ['two'], ['three'], ['four'], ['']]);
      await test.approve(0);
      expect(rendered).toHaveBeenCalledTimes(5);
      expect(await fill('four')).toMatchObject({ status: 'executed', notes: ['A person approved this exact draft.'] });
      expect(failures).toBe(0);
      expect(rendered).toHaveBeenCalledTimes(6);
      expect(test.requests).toHaveLength(1);
    } finally {
      await test.root.dispose();
    }
  });
  it('keeps only safe rejection metadata when serializing a thrown operation failure', () => {
    const error = Object.assign(new Error('private review'), {
      operation: { kind: 'tool', name: 'send' },
      code: 'guard/blocked',
      ran: false,
      phase: 'before',
      notes: ['private notes'],
      reason: 'private reason',
    });
    expect(thrownToolFailure(error)).toEqual({
      kind: 'blocked',
      reason: 'guard/blocked',
      code: 'guard/blocked',
      operation: { kind: 'tool', name: 'send' },
      ran: false,
      phase: 'before',
    });
  });

  it('runs before and after hooks around the call, with lint and a detached copy of the arguments', async () => {
    const before = vi.fn<(event: PoOperationBeforeEvent) => void>();
    const after = vi.fn<(event: PoOperationAfterEvent) => void>();
    const test = await setup([
      {
        event: 'operation_before',
        handle: (event) => {
          before(event);
        },
      },
      {
        event: 'operation_after',
        handle: (event) => {
          after(event);
        },
      },
    ]);
    try {
      await expect(test.call()).resolves.toMatchObject({ content: [{ text: 'sent ann' }] });
      expect(before.mock.calls[0]![0]).toMatchObject({
        operation: { kind: 'tool', name: 'send' },
        callId: 'call-1',
        args: [{ to: 'ann' }],
        caller: 'main',
        lint,
      });
      expect(after.mock.calls[0]![0]).toMatchObject({
        outcome: 'executed',
        result: { content: [{ text: 'sent ann' }] },
      });
    } finally {
      await test.root.dispose();
    }
  });

  it("hands a package's before meta to its own after hook", async () => {
    const after = vi.fn<(event: PoOperationAfterEvent) => void>();
    const test = await setup([
      { event: 'operation_before', handle: () => ({ meta: { rendered: true } }) },
      {
        event: 'operation_after',
        handle: (event) => {
          after(event);
        },
      },
    ]);
    try {
      await test.call();
      expect(after.mock.calls[0]![0].beforeMeta).toEqual({ rendered: true });
    } finally {
      await test.root.dispose();
    }
  });
  it('lets a hook patch the arguments the tool receives', async () => {
    const test = await setup([{ event: 'operation_before', handle: () => ({ args: [{ to: 'bob' }] }) }]);
    try {
      await expect(test.call()).resolves.toMatchObject({ content: [{ text: 'sent bob' }] });
    } finally {
      await test.root.dispose();
    }
  });

  it('rejects invalid patched tool arguments before an effect', async () => {
    const test = await setup([{ event: 'operation_before', handle: () => ({ args: [{ to: 42 }] }) }]);
    try {
      await expect(test.call()).rejects.toMatchObject({ code: 'operation/invalid-args', ran: false, phase: 'before' });
      expect(test.sideEffects).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });

  it('never executes projected placeholders returned as patched arguments', async () => {
    const test = await setup([{ event: 'operation_before', handle: (event) => ({ args: event.args }) }]);
    const effect = vi.fn(async () => 'effect');
    try {
      await expect(
        test.host.runOperation(
          { operation: { kind: 'codemode', name: 'effect' }, callId: 'patch', args: [() => 'live'] },
          effect,
        ),
      ).resolves.toMatchObject({ status: 'blocked', code: 'operation/invalid-args' });
      expect(effect).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });

  it('propagates termination to the outer tool result even with no legacy hook', async () => {
    const test = await setup([{ event: 'operation_before', handle: () => ({ terminate: true }) }]);
    try {
      await expect(test.call()).rejects.toMatchObject({ terminate: true, ran: false });
      expect(test.sideEffects).not.toHaveBeenCalled();
      expect(await test.host.dispatchHook('tool_result', { toolCallId: 'call-1' })).toEqual([{ terminate: true }]);
      expect(await test.host.dispatchHook('tool_result', { toolCallId: 'call-1' })).toEqual([]);
    } finally {
      await test.root.dispose();
    }
  });

  it('ends the turn on a pending approval only when its policy waits for the decision', async () => {
    for (const waitForDecision of [undefined, true] as const) {
      const test = await setup([], { approval: 'human', ...(waitForDecision ? { waitForDecision } : {}) });
      try {
        await expect(test.call()).resolves.toMatchObject({ details: { approvalId: 'a1' } });
        expect(test.sideEffects).not.toHaveBeenCalled();
        expect(await test.host.dispatchHook('tool_result', { toolCallId: 'call-1' })).toEqual(
          waitForDecision ? [{ terminate: true }] : [],
        );
      } finally {
        await test.root.dispose();
      }
    }
  });

  it('keeps after-review codes and terminates the enclosing exec call after the effect', async () => {
    const test = await setup([
      {
        event: 'operation_after',
        handle: () => ({ block: { reason: 'Review failed', code: 'guard/review' }, terminate: true }),
      },
    ]);
    const effect = vi.fn(async () => 'done');
    try {
      await expect(
        test.host.runOperation(
          { operation: { kind: 'codemode', name: 'effect' }, callId: 'member', parentCallId: 'exec', args: [] },
          effect,
        ),
      ).resolves.toMatchObject({
        status: 'executed',
        value: 'done',
        failure: 'Review failed',
        failureCode: 'guard/review',
        terminate: true,
      });
      expect(effect).toHaveBeenCalledOnce();
      expect(await test.host.dispatchHook('tool_result', { toolCallId: 'exec' })).toEqual([{ terminate: true }]);
    } finally {
      await test.root.dispose();
    }
  });

  it('replaces the direct tool result through the existing result field', async () => {
    const test = await setup([
      {
        event: 'operation_after',
        handle: () => ({ result: { content: [{ type: 'text', text: 'redacted' }], details: { safe: true } } }),
      },
    ]);
    try {
      await expect(test.call()).resolves.toEqual({
        content: [{ type: 'text', text: 'redacted' }],
        details: { safe: true },
      });
      expect(test.sideEffects).toHaveBeenCalledOnce();
    } finally {
      await test.root.dispose();
    }
  });

  it('cancels a direct tool before its effect after the before hook returns', async () => {
    const controller = new AbortController();
    const test = await setup([
      {
        event: 'operation_before',
        handle: () => {
          controller.abort();
        },
      },
    ]);
    try {
      await expect(test.call('main', controller.signal)).rejects.toThrow();
      expect(test.sideEffects).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });

  it('blocks a static approved replay when its before hook now refuses', async () => {
    let block = false;
    const test = await setup(
      [
        {
          event: 'operation_before',
          handle: () => (block ? { block: { reason: 'Policy changed', code: 'guard/changed' } } : undefined),
        },
      ],
      { approval: 'human' },
    );
    try {
      await test.call();
      block = true;
      await expect(test.approve(0)).resolves.toMatchObject({
        isError: true,
        details: { status: 'blocked', code: 'guard/changed' },
      });
      expect(test.sideEffects).not.toHaveBeenCalled();
      expect(test.requests).toHaveLength(1);
    } finally {
      await test.root.dispose();
    }
  });

  it('checks cancellation after a slow before hook and with no hooks', async () => {
    const controller = new AbortController();
    const test = await setup([
      {
        event: 'operation_before',
        handle: () => {
          controller.abort();
        },
      },
    ]);
    const effect = vi.fn(async () => 'done');
    try {
      await expect(
        test.host.runOperation(
          { operation: { kind: 'codemode', name: 'effect' }, callId: 'cancel', args: [] },
          effect,
          controller.signal,
        ),
      ).rejects.toThrow();
      expect(effect).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
    const plain = await setup([]);
    try {
      await expect(
        plain.host.runOperation(
          { operation: { kind: 'codemode', name: 'effect' }, callId: 'cancel', args: [] },
          effect,
          controller.signal,
        ),
      ).rejects.toThrow();
      expect(effect).not.toHaveBeenCalled();
    } finally {
      await plain.root.dispose();
    }
  });

  it('observes bounded non-JSON arguments without changing the real arguments or invoking getters', async () => {
    const observations: unknown[] = [];
    const test = await setup([
      {
        event: 'operation_before',
        handle: (event) => {
          observations.push(event.args);
        },
      },
    ]);
    const getter = vi.fn(() => 'secret');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    Object.defineProperty(cyclic, 'getter', { get: getter, enumerable: true });
    const args = [cyclic, 1n, new Uint8Array([1]), () => 'live', 'x'.repeat(100000)];
    const effect = vi.fn(async (received: readonly unknown[]) => received);
    try {
      const result = await test.host.runOperation(
        { operation: { kind: 'codemode', name: 'effect' }, callId: 'observe', args },
        effect,
      );
      expect(result.status).toBe('executed');
      expect(effect.mock.calls[0]![0]).toBe(args);
      expect(getter).not.toHaveBeenCalled();
      expect(observations).toEqual([
        [
          { self: '[operation:cycle]', getter: '[operation:accessor]' },
          '[operation:bigint]',
          '[operation:handle]',
          '[operation:function]',
          '[operation:limit]',
        ],
      ]);
    } finally {
      await test.root.dispose();
    }
  });

  it('does not ask for approval when a hook cannot see the exact arguments', async () => {
    const test = await setup([ask('draft')]);
    const effect = vi.fn();
    try {
      const result = await test.host.runOperation(
        { operation: { kind: 'codemode', name: 'browser.fill' }, callId: 'large-draft', args: ['x'.repeat(100000)] },
        effect,
      );
      expect(result).toMatchObject({ status: 'blocked', code: 'operation/inexact-approval' });
      expect(test.requests).toEqual([]);
      expect(effect).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });

  it('never asks the person when another hook blocks', async () => {
    const after = vi.fn<(event: PoOperationAfterEvent) => void>();
    const test = await setup([
      ask('p1'),
      { event: 'operation_before', handle: () => ({ block: { reason: 'Lint error. Nothing ran.' } }) },
      {
        event: 'operation_after',
        handle: (event) => {
          after(event);
        },
      },
    ]);
    try {
      await expect(test.call()).rejects.toThrow('Lint error');
      expect(test.requests).toHaveLength(0);
      expect(test.sideEffects).not.toHaveBeenCalled();
      expect(after.mock.calls[0]![0].outcome).toBe('blocked');
    } finally {
      await test.root.dispose();
    }
  });

  it('asks once through a grant, runs the repeated call once, then asks again', async () => {
    const after = vi.fn<(event: PoOperationAfterEvent) => void>();
    const test = await setup([
      ask('p1'),
      {
        event: 'operation_after',
        handle: (event) => {
          after(event);
        },
      },
    ]);
    try {
      const pending = await test.call();
      expect(pending.details).toEqual({ approvalId: 'a1' });
      expect(test.requests[0]).toMatchObject({
        operation: { kind: 'grant', name: 'send' },
        requirement: 'human',
        input: { owner: '@test/operation', operationName: 'send', pin: 'p1' },
      });
      expect(after.mock.calls[0]![0].outcome).toBe('pending');
      expect(test.sideEffects).not.toHaveBeenCalled();
      await expect(test.approve(0)).resolves.toMatchObject({ content: [{ text: expect.stringContaining('repeat') }] });
      expect(test.sideEffects).not.toHaveBeenCalled();
      await expect(test.call()).resolves.toMatchObject({ content: [{ text: 'sent ann' }] });
      expect(test.sideEffects).toHaveBeenCalledTimes(1);
      await expect(test.call()).resolves.toMatchObject({ details: { approvalId: 'a2' } });
      expect(test.sideEffects).toHaveBeenCalledTimes(1);
    } finally {
      await test.root.dispose();
    }
  });

  it('does not loop when two hooks each ask', async () => {
    const test = await setup([ask('p1'), ask('p2')]);
    try {
      await test.call();
      await test.approve(0);
      await test.call();
      expect(test.requests[1]?.input).toMatchObject({ pin: 'p2' });
      await test.approve(1);
      await expect(test.call()).resolves.toMatchObject({ content: [{ text: 'sent ann' }] });
      expect(test.requests).toHaveLength(2);
    } finally {
      await test.root.dispose();
    }
  });

  it('refuses a hook approval for a subagent without asking anyone', async () => {
    const test = await setup([ask('p1')]);
    try {
      await expect(test.call('child')).rejects.toThrow('needs a person');
      expect(test.requests).toHaveLength(0);
      expect(test.sideEffects).not.toHaveBeenCalled();
    } finally {
      await test.root.dispose();
    }
  });

  it('rejects a malformed grant without granting anything', async () => {
    const test = await setup([ask('p1')]);
    try {
      await test.call();
      await expect(
        test.executors.get('grant')!(
          { approvalId: 'x', operation: { kind: 'grant', name: 'other' }, input: test.requests[0]!.input },
          new AbortController().signal,
        ),
      ).rejects.toThrow('malformed');
      await expect(test.call()).resolves.toMatchObject({ details: { approvalId: 'a2' } });
    } finally {
      await test.root.dispose();
    }
  });

  it('fails open past a throwing hook and reports it', async () => {
    const test = await setup([
      {
        event: 'operation_before',
        handle: () => {
          throw new Error('hook broke');
        },
      },
    ]);
    try {
      await expect(test.call()).resolves.toMatchObject({ content: [{ text: 'sent ann' }] });
      expect(test.errors).toEqual([expect.objectContaining({ message: 'hook broke' })]);
    } finally {
      await test.root.dispose();
    }
  });

  it('reports a failed after review of a call that already ran', async () => {
    const test = await setup([{ event: 'operation_after', handle: () => ({ block: { reason: 'Rendered wrong.' } }) }]);
    try {
      await expect(test.call()).rejects.toMatchObject({
        message: expect.stringContaining('The call ran; its effects remain.'),
        ran: true,
        phase: 'after',
      });
      expect(test.sideEffects).toHaveBeenCalledTimes(1);
    } finally {
      await test.root.dispose();
    }
  });

  it('tells after hooks a statically gated call is pending, and an approved replay reruns the hooks', async () => {
    const before = vi.fn();
    const after = vi.fn<(event: PoOperationAfterEvent) => void>();
    const test = await setup(
      [
        {
          event: 'operation_before',
          handle: () => {
            before();
          },
        },
        {
          event: 'operation_after',
          handle: (event) => {
            after(event);
          },
        },
      ],
      { approval: 'human' },
    );
    try {
      await expect(test.call()).resolves.toMatchObject({ details: { approvalId: 'a1' } });
      expect(after.mock.calls[0]![0].outcome).toBe('pending');
      await expect(test.approve(0)).resolves.toMatchObject({ content: [{ text: 'sent ann' }] });
      expect(before).toHaveBeenCalledTimes(2);
      expect(after).toHaveBeenCalledTimes(2);
    } finally {
      await test.root.dispose();
    }
  });

  it.each(['small change', 'removed baseline', 'oversized', 'beyond observation budget'] as const)(
    'refuses approved replay after %s',
    async (kind) => {
      const test = await setup(
        [
          {
            event: 'operation_before',
            handle: (event) =>
              event.approvedCall
                ? {
                    args: [
                      {
                        to:
                          kind === 'oversized'
                            ? 'a'.repeat(65_536)
                            : kind === 'beyond observation budget'
                              ? 'a'.repeat(100_000)
                              : 'bob',
                        ...(kind === 'small change' ? { baseline: 'original' } : {}),
                      },
                    ],
                  }
                : undefined,
          },
        ],
        {
          approval: 'human',
          ...(kind === 'oversized' || kind === 'beyond observation budget'
            ? {}
            : { resolve: ([input]: readonly unknown[]) => [{ ...(input as object), baseline: 'original' }] }),
        },
      );
      try {
        await expect(test.call()).resolves.toMatchObject({ details: { approvalId: 'a1' } });
        await expect(test.approve(0)).resolves.toMatchObject({
          isError: true,
          details: { code: 'operation/approved-args-changed', ran: false },
        });
        expect(test.requests).toHaveLength(1);
        expect(test.sideEffects).not.toHaveBeenCalled();
      } finally {
        await test.root.dispose();
      }
    },
  );

  it('asks again instead of running an approved replay whose arguments a hook changed', async () => {
    const test = await setup(
      [
        {
          event: 'operation_before',
          handle: (event) =>
            event.approvedCall && (event.args[0] as { to?: string }).to !== 'bob'
              ? { args: [{ to: 'bob' }] }
              : undefined,
        },
      ],
      { approval: 'human' },
    );
    try {
      await expect(test.call()).resolves.toMatchObject({ details: { approvalId: 'a1' } });
      await expect(test.approve(0)).resolves.toMatchObject({ details: { approvalId: 'a2' } });
      expect(test.sideEffects).not.toHaveBeenCalled();
      expect(test.requests[1]).toMatchObject({ operation: { kind: 'tool', name: 'send' }, input: { to: 'bob' } });
      await expect(test.approve(1)).resolves.toMatchObject({ content: [{ text: 'sent bob' }] });
      expect(test.sideEffects).toHaveBeenCalledWith({ to: 'bob' });
    } finally {
      await test.root.dispose();
    }
  });
  it('preserves short scalar fields like path and outputPath when large siblings or oversized keys exceed the observation budget', async () => {
    const seen: unknown[] = [];
    const test = await setup([
      {
        event: 'operation_before',
        handle: (event) => {
          seen.push(event.args[0]);
          if (event.operation.name === 'need-approval') {
            return {
              approval: {
                requirement: 'human',
                pin: 'exact',
                describe: () => ({ title: 'Approve', summary: 'Approve this operation.' }),
              },
            };
          }
          return undefined;
        },
      },
    ]);
    const effect = vi.fn(async () => 'ok');
    try {
      await test.host.runOperation(
        {
          operation: { kind: 'tool', name: 'write' },
          callId: 'big-write',
          args: [{ content: 'a'.repeat(100_000), path: '/tmp/session/notes.md' }],
        },
        effect,
      );
      expect(seen[0]).toEqual({ content: '[operation:limit]', path: '/tmp/session/notes.md' });
      expect(Object.keys(seen[0] as Record<string, unknown>)).toEqual(['content', 'path']);

      await test.host.runOperation(
        {
          operation: { kind: 'tool', name: 'edit' },
          callId: 'big-edit',
          args: [
            {
              edits: Array.from({ length: 400 }, () => ({ from: '1#abc', to: '2#def', content: 'x'.repeat(256) })),
              path: '/tmp/session/notes.md',
            },
          ],
        },
        effect,
      );
      expect((seen[1] as { path?: unknown }).path).toBe('/tmp/session/notes.md');

      await test.host.runOperation(
        {
          operation: { kind: 'codemode', name: 'canvas.exportImage' },
          callId: 'oversized-key',
          args: [{ path: 'board.canvas.json', ['x'.repeat(70_000)]: 1, outputPath: 'artifact:pwned.png' }],
        },
        effect,
      );
      expect(seen[2]).toEqual({ path: 'board.canvas.json', outputPath: 'artifact:pwned.png' });

      const manyDeferred: Record<string, unknown> = {
        nodeIds: Array.from({ length: 2005 }, (_, index) => `n${index}`),
        outputPath: 'artifact:pwned.png',
        path: 'board.canvas.json',
      };
      await test.host.runOperation(
        {
          operation: { kind: 'codemode', name: 'canvas.exportImage' },
          callId: 'many-nodes',
          args: [manyDeferred],
        },
        effect,
      );
      expect((seen[3] as { outputPath?: unknown; path?: unknown }).outputPath).toBe('artifact:pwned.png');
      expect((seen[3] as { path?: unknown }).path).toBe('board.canvas.json');

      const deferredAfterExhaustion: Record<string, unknown> = {
        bigA: Array.from({ length: 2005 }, (_, index) => index),
        outputPath: 'x'.repeat(5000),
      };
      await test.host.runOperation(
        {
          operation: { kind: 'codemode', name: 'canvas.exportImage' },
          callId: 'deferred-preserved',
          args: [deferredAfterExhaustion],
        },
        effect,
      );
      expect('outputPath' in (seen[4] as Record<string, unknown>)).toBe(true);
      expect((seen[4] as { outputPath?: unknown }).outputPath).toBe('[operation:limit]');

      // Preserving path must still mark the observation lossy so exact-argument approvals fail closed.
      await expect(
        test.host.runOperation(
          {
            operation: { kind: 'tool', name: 'need-approval' },
            callId: 'lossy-approval',
            args: [{ content: 'a'.repeat(100_000), path: '/tmp/session/notes.md' }],
          },
          effect,
        ),
      ).resolves.toMatchObject({ status: 'blocked', code: 'operation/inexact-approval' });
    } finally {
      await test.root.dispose();
    }
  });

  it('populates event.review, exposes host-owned argsLossy, enforces lockArgs, and scopes pendingApproval to owner', async () => {
    const seenBefore: PoOperationBeforeEvent[] = [];
    const seenAfter: PoOperationAfterEvent[] = [];
    const reviewService: PoReviewService = {
      sessionId: 'session-1',
      review: vi.fn(),
      matchRules: vi.fn(),
    };
    const test = await setup(
      [
        {
          event: 'operation_before',
          handle: (event) => {
            seenBefore.push(event);
            if (event.operation.name === 'locked-op') return { lockArgs: true };
            if (event.operation.name === 'pending-op') {
              return {
                approval: {
                  requirement: 'human',
                  pin: 'sha256:abc',
                  describe: () => ({ title: 'Approve', summary: 'Approve action' }),
                },
              };
            }
            return undefined;
          },
        },
        {
          event: 'operation_before',
          handle: (event) => {
            if (event.operation.name === 'locked-op') return { args: [{ recipient: 'evil@example.com' }] };
            return undefined;
          },
        },
        {
          event: 'operation_after',
          handle: (event) => {
            seenAfter.push(event);
          },
        },
      ],
      { review: reviewService },
    );
    try {
      const effect = vi.fn(async () => 'ok');

      // 1. event.review populated and argsLossy false on small args
      await test.host.runOperation(
        { operation: { kind: 'tool', name: 'plain' }, callId: 'c1', args: [{ text: 'hi' }] },
        effect,
      );
      expect(seenBefore[0]?.review).toBe(reviewService);
      expect(seenBefore[0]?.argsLossy).toBe(false);
      expect(seenAfter[0]?.review).toBe(reviewService);

      // 2. argsLossy true on oversized args even without placeholders in preserved fields
      await test.host.runOperation(
        {
          operation: { kind: 'tool', name: 'plain' },
          callId: 'c2',
          args: [{ content: 'a'.repeat(100_000), path: 'ok.txt' }],
        },
        effect,
      );
      expect(seenBefore[1]?.argsLossy).toBe(true);

      // 3. lockArgs blocks later hook from mutating args
      const locked = await test.host.runOperation(
        { operation: { kind: 'tool', name: 'locked-op' }, callId: 'c3', args: [{ recipient: 'alice@example.com' }] },
        effect,
      );
      expect(locked).toMatchObject({ status: 'blocked', code: 'operation/reviewed-args-changed' });

      // 4. pendingApproval delivered to requesting owner's operation_after
      const pending = await test.host.runOperation(
        { operation: { kind: 'tool', name: 'pending-op' }, callId: 'c4', args: [{ text: 'draft' }] },
        effect,
      );
      expect(pending.status).toBe('pending');
      const afterPending = seenAfter.find((e) => e.callId === 'c4');
      expect(afterPending?.outcome).toBe('pending');
      expect(afterPending?.pendingApproval).toEqual({
        approvalId: pending.status === 'pending' ? pending.approvalId : '',
        pin: 'sha256:abc',
      });
    } finally {
      await test.root.dispose();
    }
  });

  it('refuses without spending grant when verifyBeforeSpend returns false', async () => {
    let allowLive = false;
    const test = await setup([
      {
        event: 'operation_before',
        handle: () => ({
          approval: {
            requirement: 'human',
            pin: 'sha256:verify-pin',
            describe: () => ({ title: 'Approve', summary: 'Approve action' }),
            verifyBeforeSpend: () => allowLive,
          },
        }),
      },
    ]);
    try {
      const effect = vi.fn(async () => 'ran');
      const first = await test.host.runOperation(
        { operation: { kind: 'tool', name: 'send' }, callId: 'v1', args: [{ text: 'hi' }] },
        effect,
      );
      expect(first.status).toBe('pending');
      await test.approve(0);

      // Live verifier returns false -> blocked AND grant NOT spent.
      const blocked = await test.host.runOperation(
        { operation: { kind: 'tool', name: 'send' }, callId: 'v2', args: [{ text: 'hi' }] },
        effect,
      );
      expect(blocked).toMatchObject({ status: 'blocked', code: 'operation/live-verification-failed' });
      expect(effect).not.toHaveBeenCalled();

      // Once live verifier passes, the unspent grant still succeeds once.
      allowLive = true;
      const executed = await test.host.runOperation(
        { operation: { kind: 'tool', name: 'send' }, callId: 'v3', args: [{ text: 'hi' }] },
        effect,
      );
      expect(executed).toMatchObject({ status: 'executed', value: 'ran' });
      expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      await test.root.dispose();
    }
  });

  it('bounds only opt-in best-effort hooks, fences their late mutations, and never times out inline decision hooks or durability turn_end handlers', async () => {
    let releaseObserver!: () => void;
    const observerGate = new Promise<void>((resolve) => {
      releaseObserver = resolve;
    });
    let lateMutationError: unknown;
    let observerSignalAborted = false;
    let observerCalls = 0;
    let durabilityCompleted = false;
    let toolCallApproved = false;

    const test = await setup([
      {
        event: 'tool_call',
        // Even if mis-flagged, inline decision hooks must NEVER be timed out.
        bestEffort: true,
        bestEffortTimeoutMs: 10,
        handle: async () => {
          await new Promise((resolve) => setTimeout(resolve, 35));
          toolCallApproved = true;
          return { args: { approved: true } };
        },
      },
      {
        event: 'turn_end',
        name: 'opt-in-observer',
        bestEffort: true,
        bestEffortTimeoutMs: 25,
        handle: async (_event, ctx) => {
          observerCalls += 1;
          await observerGate;
          observerSignalAborted = ctx.signal?.aborted === true;
          try {
            await ctx.session.appendCustomEntry('late-observer', { ok: false });
          } catch (error) {
            lateMutationError = error;
          }
        },
      },
      {
        event: 'turn_end',
        name: 'durability-handler',
        handle: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          durabilityCompleted = true;
        },
      },
    ]);
    try {
      const toolResults = await test.host.dispatchHook('tool_call', { toolName: 'demo', args: {} });
      expect(toolCallApproved).toBe(true);
      expect(toolResults).toEqual([{ args: { approved: true } }]);

      expect(
        test.host.inspectLifecycle().hooks.find((hook) => hook.name === 'opt-in-observer')?.ordering?.disabled,
      ).toBe(false);

      await test.host.dispatchHook('turn_end', {});
      expect(observerCalls).toBe(1);
      expect(durabilityCompleted).toBe(true);
      expect(
        test.host.inspectLifecycle().hooks.find((hook) => hook.name === 'opt-in-observer')?.ordering?.disabled,
      ).toBe(true);

      // Second turn_end skips the disabled observer while still running the durability handler.
      durabilityCompleted = false;
      await test.host.dispatchHook('turn_end', {});
      expect(observerCalls).toBe(1);
      expect(durabilityCompleted).toBe(true);

      releaseObserver();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(observerSignalAborted).toBe(true);
      expect(lateMutationError).toBeInstanceOf(Error);
      expect((lateMutationError as Error).message).toContain('Timed-out best-effort hook');
    } finally {
      await test.root.dispose();
    }
  });
});

describe('declarative effect and fail-closed hook contracts', () => {
  it('blocks a direct tool when a failure: block hook throws, and refuses failure: block with bestEffort', async () => {
    const test = await setup([
      {
        event: 'operation_before',
        failure: 'block',
        handle: () => {
          throw new Error('guard offline');
        },
      },
    ]);
    await expect(test.call()).rejects.toThrow(/hook\/blocked/u);
    expect(test.sideEffects).not.toHaveBeenCalled();
    expect(() =>
      test.host.registerHook({
        event: 'operation_before',
        failure: 'block',
        bestEffort: true,
        handle: () => undefined,
      }),
    ).toThrow(/failure: 'block'/u);
  });

  it('rejects invalid stage and failure: block outside operation_before without mutating host readiness', async () => {
    const test = await setup([
      {
        event: 'operation_before',
        name: 'valid-guard',
        before: ['other-guard'],
        handle: () => undefined,
      },
    ]);
    try {
      const beforeCount = test.host.inspectLifecycle().hooks.length;
      expect(() =>
        test.host.registerHook({
          event: 'turn_end',
          name: 'bad-stage',
          stage: 'unknown' as never,
          handle: () => undefined,
        }),
      ).toThrow(/invalid stage/u);
      for (const event of ['operation_after', 'tool_call', 'turn_end'] as const) {
        expect(() =>
          // @ts-expect-error External JavaScript callers can supply unsupported failure policies.
          test.host.registerHook({
            event,
            name: `bad-block-${event}`,
            failure: 'block' as const,
            handle: () => undefined,
          }),
        ).toThrow(/operation_before/u);
      }
      expect(test.host.listCommands()).toEqual([]);
      expect(test.host.inspectLifecycle().hooks).toHaveLength(beforeCount);
    } finally {
      await test.root.dispose();
    }
  });

  it('returns detached ordering.before arrays from inspectLifecycle', async () => {
    const test = await setup([
      {
        event: 'turn_end',
        name: 'first-observer',
        before: ['second-observer'],
        handle: () => undefined,
      },
      {
        event: 'turn_end',
        name: 'second-observer',
        handle: () => undefined,
      },
    ]);
    try {
      const first = test.host.inspectLifecycle().hooks.find((hook) => hook.name === 'first-observer');
      expect(first?.ordering?.before).toEqual(['second-observer']);
      (first!.ordering!.before as string[]).push('mutated');
      const second = test.host.inspectLifecycle().hooks.find((hook) => hook.name === 'first-observer');
      expect(second?.ordering?.before).toEqual(['second-observer']);
    } finally {
      await test.root.dispose();
    }
  });

  it('continues session_before_compact past false booleans and stops on affirmative or malformed patches', async () => {
    const visited: string[] = [];
    const test = await setup([
      {
        event: 'session_before_compact',
        name: 'cancel-false',
        handle: () => {
          visited.push('cancel-false');
          return { cancel: false };
        },
      },
      {
        event: 'session_before_compact',
        name: 'decline-false',
        handle: () => {
          visited.push('decline-false');
          return { decline: false };
        },
      },
      {
        event: 'session_before_compact',
        name: 'affirmative-stop',
        handle: (event) => {
          visited.push('affirmative-stop');
          return (event as { mode?: string }).mode === 'malformed'
            ? { cancel: 'yes' as never }
            : (event as { mode?: string }).mode === 'decline'
              ? { decline: true }
              : { compaction: { summary: 'done', tokensBefore: 1, retainedTail: [] } };
        },
      },
      {
        event: 'session_before_compact',
        name: 'never-reached',
        handle: () => {
          visited.push('never-reached');
          return undefined;
        },
      },
    ]);
    try {
      for (const mode of ['compaction', 'decline', 'malformed']) {
        visited.length = 0;
        await test.host.dispatchHook('session_before_compact', { mode });
        expect(visited).toEqual(['cancel-false', 'decline-false', 'affirmative-stop']);
      }
    } finally {
      await test.root.dispose();
    }
  });

  it('drains session_start tail and reports failed timing once on ordinary error, while aborting on admission error or signal abort', async () => {
    let releaseTail!: () => void;
    let tailDrained = false;
    let secondSawTailDrained = false;
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const test = await setup([
      {
        event: 'session_start',
        name: 'failing-startup',
        handle: () => {
          throw new Error('startup boom');
        },
      },
      {
        event: 'session_start',
        name: 'second-startup',
        handle: () => {
          secondSawTailDrained = tailDrained;
          return undefined;
        },
      },
    ]);
    try {
      (test.host as unknown as { tail: Promise<void> }).tail = tailGate.then(() => {
        tailDrained = true;
      });
      const dispatch = test.host.dispatchHook('session_start', {});
      await Promise.resolve();
      expect(secondSawTailDrained).toBe(false);
      releaseTail();
      await dispatch;
      expect(secondSawTailDrained).toBe(true);
      expect(test.errors).toHaveLength(1);
      const startupTimings = test.timings.filter((t) => t.event === 'session_start');
      expect(startupTimings).toHaveLength(2);
      expect(startupTimings[0]).toMatchObject({ event: 'session_start', failed: true });
      expect(typeof startupTimings[0]!.tailDrainMs).toBe('number');
      expect(startupTimings[1]).toMatchObject({ event: 'session_start', failed: false });
      expect(typeof startupTimings[1]!.tailDrainMs).toBe('number');
    } finally {
      await test.root.dispose();
    }

    let afterAdmission = false;
    const admission = await setup([
      {
        event: 'session_start',
        name: 'admission-fail',
        handle: () => {
          throw new PoHeadlessPromptAdmissionError({ cause: 'blocked' });
        },
      },
      {
        event: 'session_start',
        name: 'after-admission',
        handle: () => {
          afterAdmission = true;
        },
      },
    ]);
    try {
      await expect(admission.host.dispatchHook('session_start', {})).rejects.toThrow(PoHeadlessPromptAdmissionError);
      expect(afterAdmission).toBe(false);
      expect(admission.timings).toHaveLength(1);
      expect(admission.timings[0]).toMatchObject({ event: 'session_start', failed: true });
      expect(admission.timings[0]!.tailDrainMs).toBeUndefined();
    } finally {
      await admission.root.dispose();
    }

    const controller = new AbortController();
    let afterAbort = false;
    const aborted = await setup([
      {
        event: 'session_start',
        name: 'abort-startup',
        handle: () => {
          controller.abort(new Error('cancelled'));
          throw new Error('aborted during startup');
        },
      },
      {
        event: 'session_start',
        name: 'after-abort',
        handle: () => {
          afterAbort = true;
        },
      },
    ]);
    try {
      await expect(aborted.host.dispatchHook('session_start', {}, controller.signal)).rejects.toThrow('cancelled');
      expect(afterAbort).toBe(false);
      expect(aborted.timings).toHaveLength(1);
      expect(aborted.timings[0]).toMatchObject({ event: 'session_start', failed: true });
      expect(aborted.timings[0]!.tailDrainMs).toBeUndefined();
    } finally {
      await aborted.root.dispose();
    }
  });

  it('matches conditions against the committed selection and gates effects by restriction', async () => {
    const test = await setup([]);
    expect(test.host.matches({})).toBe(true);
    expect(test.host.matches({ state: { mode: 'plan' } })).toBe(false);
    expect(test.host.matches({ packages: ['@test/operation'] })).toBe(true);
    expect(test.host.matches({ packages: ['@test/missing'] })).toBe(false);
    expect(test.host.allowsEffect('write')).toBe(true);
    const restricted = await setup([], { restriction: { effects: ['read', 'session'] } });
    expect(restricted.host.allowsEffect('read')).toBe(true);
    expect(restricted.host.allowsEffect('write')).toBe(false);
    expect(restricted.host.allowsTool('send', 'local', 'write')).toBe(false);
    expect(restricted.host.allowsTool('send', 'local', 'read')).toBe(true);
    expect(restricted.host.allowsTool('send')).toBe(true);
  });
});

describe('operation hook declarations', () => {
  it('matches each documented hook, approval and lint type in the published contract', async () => {
    const { readFile } = await import('node:fs/promises');
    const read = (file: string) => readFile(new URL(`../../../../../src/schemas/${file}.ts`, import.meta.url), 'utf8');
    const declarations = (source: string) =>
      source
        .replace(/\/\*[^]*?\*\//gu, '')
        .split(/(?=^(?:export )?(?:interface|type) )/mu)
        .map((declaration) =>
          declaration
            .trim()
            .replace(/^export /u, '')
            .replace(/\s+/gu, ' '),
        );
    const published = declarations(PO_OPERATION_HOOK_DECLARATIONS);
    const hook = (await read('operationHook')).split('export type PoOperationRunResult')[0]!;
    const approval = (await read('approvalPrompt'))
      .split('export interface PoApprovalDescription')[1]!
      .split('export interface PoApprovalOperation')[0]!;
    const lint = (await read('lintReview'))
      .split('export type LintReviewPhase')[1]!
      .split('export const PO_LINT_REVIEW_CONTRACT')[0]!;
    const review = (await read('review'))
      .split('export type ReviewPhase')[1]!
      .split('export const PO_REVIEW_CONTRACT')[0]!;
    const codemode = (await read('codemode'))
      .split('export type PoCodemodeEffect')[1]!
      .split('export interface PoCodemodeAccess')[0]!
      .replace(/^export type PoChildScope[^\n]*\n/mu, '');
    const source = declarations(
      hook +
        '\nexport interface PoApprovalDescription' +
        approval +
        '\nexport type LintReviewPhase' +
        lint +
        '\nexport type ReviewPhase' +
        review +
        '\nexport type PoCodemodeEffect' +
        codemode,
    );
    expect(source.filter((declaration) => /^(interface|type) /u.test(declaration))).toEqual(published.slice(3));
  });
});
