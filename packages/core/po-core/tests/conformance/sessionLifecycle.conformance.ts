import type { DirectHarnessRuntime } from '../../src/server/directHarnessRuntime';

/**
 * Shared session lifecycle conformance (plan 0.3): every host runs the same stop, steer, queue, park,
 * pause, resume and wake scenarios against its own runtime factory, so Node and Durable Object hosts
 * cannot drift. A host supplies `open` (fresh or reopened by id) and a test API (`it`, `expect`).
 */
export interface LifecycleConformanceHost {
  readonly name: string;
  open(sessionId: string, options?: { resume?: boolean }): Promise<DirectHarnessRuntime>;
}

export interface LifecycleConformanceApi {
  it(name: string, run: () => Promise<void>): void;
  expect: typeof import('vitest').expect;
  waitFor: typeof import('vitest').vi.waitFor;
}

export function defineSessionLifecycleConformance(host: LifecycleConformanceHost, api: LifecycleConformanceApi): void {
  const { it, expect, waitFor } = api;
  let next = 0;
  const id = (label: string) => `conformance_${label}_${next++}`;

  it(`[${host.name}] stop ends the run, holds later automatic input and reports holdReason stopped`, async () => {
    const runtime = await host.open(id('stop'));
    try {
      await runtime.submitPrompt('long task');
      await waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('run'));
      await runtime.abort();
      // The aborted run settles asynchronously; Stop itself is durable at once.
      expect((await runtime.readLifecycle()).holdReason).toBe('stopped');
      await waitFor(async () => expect((await runtime.readLifecycle()).operation).toBeNull());
      const held = await runtime.submitInternalMessage('peer note', 'followUp', 'conformance-peer', 'guard:ok');
      expect(held.heldAtAdmission).toBe('stopped');
    } finally {
      await runtime.dispose();
    }
  });

  it(`[${host.name}] resume after stop clears the hold and drains held input`, async () => {
    const runtime = await host.open(id('resume'));
    try {
      await runtime.submitPrompt('task');
      await waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('run'));
      await runtime.abort();
      await runtime.resumeQueue();
      const lifecycle = await runtime.readLifecycle();
      expect(lifecycle.paused).toBe(false);
      expect(lifecycle.holdReason).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });

  it(`[${host.name}] a person's prompt after stop ends the hold, so automatic input wakes again`, async () => {
    const runtime = await host.open(id('reprompt'));
    try {
      await runtime.submitPrompt('task');
      await waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('run'));
      await runtime.abort();
      await waitFor(async () => expect((await runtime.readLifecycle()).operation).toBeNull());
      expect((await runtime.readLifecycle()).holdReason).toBe('stopped');
      await runtime.submitPrompt('next task');
      await waitFor(async () => expect((await runtime.readLifecycle()).holdReason).toBeUndefined());
      const wake = await runtime.submitInternalMessage('runner finished', 'followUp', 'conformance-runner', 'guard:ok');
      // It may wait behind the running turn, but it is never held by the earlier Stop.
      expect(wake.heldAtAdmission === 'stopped').toBe(false);
      await runtime.abort();
    } finally {
      await runtime.dispose();
    }
  });

  it(`[${host.name}] a Stop releases on its own after its window, so a held trigger still wakes the agent`, async () => {
    const runtime = await host.open(id('ttl'));
    try {
      await runtime.submitPrompt('task');
      await waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('run'));
      await runtime.abort();
      await waitFor(async () => expect((await runtime.readLifecycle()).operation).toBeNull());
      // A runner, task, wake or calendar completion arrives inside the Stop window and is held, not dropped.
      await runtime.submitInternalMessage('runner finished', 'followUp', 'conformance-ttl');
      expect((await runtime.readLifecycle()).holdReason).toBe('stopped');
      // Nobody presses Resume: the Stop window passes and the held trigger starts a run.
      await waitFor(
        async () => {
          const lifecycle = await runtime.readLifecycle();
          expect(lifecycle.holdReason).toBeUndefined();
          expect(lifecycle.operation?.kind).toBe('run');
        },
        { timeout: 10_000, interval: 100 },
      );
      await runtime.abort();
    } finally {
      await runtime.dispose();
    }
  });

  it(`[${host.name}] steer reaches the running turn without starting a second run`, async () => {
    const runtime = await host.open(id('steer'));
    try {
      const actor = { kind: 'member', issuer: 'conformance', subject: 'author' } as const;
      await runtime.submitPrompt('task', undefined, undefined, undefined, actor);
      await waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('run'));
      const { operation } = await runtime.readLifecycle();
      if (operation?.kind !== 'run') throw new Error('Run ended before steer');
      await runtime.steer('extra guidance', undefined, operation.id, actor);
      expect((await runtime.readLifecycle()).operation?.id).toBe(operation.id);
      await runtime.abort();
    } finally {
      await runtime.dispose();
    }
  });

  it(`[${host.name}] queued follow-up is retained while busy and removable`, async () => {
    const runtime = await host.open(id('queue'));
    try {
      await runtime.submitPrompt('task');
      await waitFor(async () => expect((await runtime.readLifecycle()).operation?.kind).toBe('run'));
      const { id: queued } = await runtime.enqueueAutomatic('later');
      expect((await runtime.readLifecycle()).queue.some((item) => item.id === queued)).toBe(true);
      expect(await runtime.removeQueued(queued)).toBe('removed');
      await runtime.abort();
    } finally {
      await runtime.dispose();
    }
  });

  it(`[${host.name}] park and wake: staged nextTurn input survives a restart`, async () => {
    const sessionId = id('wake');
    const first = await host.open(sessionId);
    await first.submitInternalMessage('parked context', 'nextTurn');
    await waitFor(async () => expect(Number((await first.readState()).pendingMessageCount)).toBeGreaterThanOrEqual(1));
    await first.dispose();
    const woken = await host.open(sessionId, { resume: true });
    try {
      expect(Number((await woken.readState()).pendingMessageCount)).toBeGreaterThanOrEqual(1);
    } finally {
      await woken.dispose();
    }
  });

  it(`[${host.name}] pause across restart: a fresh Stop stays held after reopen`, async () => {
    const sessionId = id('pause');
    const first = await host.open(sessionId);
    await first.submitPrompt('task');
    await waitFor(async () => expect((await first.readLifecycle()).operation?.kind).toBe('run'));
    await first.abort();
    await first.dispose();
    const reopened = await host.open(sessionId, { resume: true });
    try {
      expect((await reopened.readLifecycle()).holdReason).toBe('stopped');
    } finally {
      await reopened.dispose();
    }
  });
}
