import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import {
  createDeliver,
  createEnqueueDelivery,
  estimateEventBytes,
} from '../../../../../src/server/directHarnessRuntimeLifecycle';
import type { LaneRuntimeScope } from '../../../../../src/server/directHarnessRuntimeScope';
import { bindGenerationContext, makeGenerationGate } from '../../../../../src/server/generationGate';
import type { HarnessEvent } from '../../../../../src/types/server/directHarnessRuntime';

bindGenerationContext(createNodePlatform().asyncContext);

it('coalesces a flood of unsent tool windows and waits for capacity without losing ordered control events', async () => {
  const received: HarnessEvent[] = [];
  const scope = {
    totalQueuedDepth: 0,
    queueBudget: { used: 0 },
    eventsSettled: Promise.resolve(),
    maxExtensionQueueDepth: 3,
    maxExtensionQueueBytes: 1024,
    handleQueueOverload: vi.fn(),
    estimateEventBytes,
    async deliver(event: HarnessEvent) {
      received.push(event);
    },
  } as unknown as LaneRuntimeScope<undefined>;
  const enqueue = createEnqueueDelivery(scope);
  const snapshot = (index: number): HarnessEvent => ({
    type: 'tool_execution_update',
    toolCallId: 'one',
    toolName: 'tool',
    partialResult: { content: [{ type: 'text', text: `${index}:${'界'.repeat(200)}` }] },
  });
  expect(enqueue({ type: 'run_start' }, BACKGROUND_CONTEXT)).toBeUndefined();
  await Promise.resolve(); // The first listener is in flight.
  for (let i = 0; i < 1000; i++) expect(enqueue(snapshot(i), BACKGROUND_CONTEXT)).toBeUndefined();
  const control: HarnessEvent = { type: 'queue_update', queues: Array.from({ length: 24 }, () => ({ kind: 'steer' })) };
  const drain = enqueue(control, BACKGROUND_CONTEXT);
  expect(drain).toBeInstanceOf(Promise);
  expect(scope.totalQueuedDepth).toBe(2);
  expect(scope.queueBudget.used).toBeLessThanOrEqual(scope.maxExtensionQueueBytes);
  expect(scope.handleQueueOverload).toHaveBeenCalledOnce();
  await drain;
  expect(received).toEqual([{ type: 'run_start' }, snapshot(999), control]);
  expect(scope.queueBudget.used).toBe(0);
  // Multiple projections within a single publication are not a stuck listener.
  expect(enqueue(snapshot(1), BACKGROUND_CONTEXT)).toBeUndefined();
  await enqueue(control, BACKGROUND_CONTEXT);
  expect(received.slice(-2)).toEqual([snapshot(1), control]);
  expect(scope.handleQueueOverload).toHaveBeenCalledOnce();
});

it('delivers queued run events after the publishing request releases its lease', async () => {
  const log = makeGenerationGate();
  const started = vi.fn();
  const emit = vi.fn();
  const scope = {
    totalQueuedDepth: 0,
    queueBudget: { used: 0 },
    eventsSettled: Promise.resolve(),
    maxExtensionQueueDepth: 3,
    maxExtensionQueueBytes: 1024,
    estimateEventBytes,
    emit,
    eventListeners: new Set([() => log.request('@agimon-ai/po-log', started)]),
  } as unknown as LaneRuntimeScope<undefined>;
  scope.deliver = createDeliver(scope);
  const enqueue = createEnqueueDelivery(scope);
  makeGenerationGate().request('publisher', () => {
    expect(enqueue({ type: 'run_start' }, BACKGROUND_CONTEXT)).toBeUndefined();
  });
  await scope.eventsSettled;
  expect(emit).not.toHaveBeenCalled();
  expect(started).toHaveBeenCalledOnce();

  // A real retirement between publication and delivery must still reject the hook.
  expect(enqueue({ type: 'run_start' }, BACKGROUND_CONTEXT)).toBeUndefined();
  await log.drain(0);
  await scope.eventsSettled;
  expect(emit).toHaveBeenCalledWith({ type: 'handler_error', error: expect.stringContaining('is reloading') });
  expect(started).toHaveBeenCalledOnce();
});
