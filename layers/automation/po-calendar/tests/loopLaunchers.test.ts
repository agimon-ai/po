import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_CALENDAR_SUMMARY_LENGTH } from '../src/constants/calendar';
import type {
  CalendarActionExecution,
  CalendarActionResult,
  LoopLaunchRequest,
  LoopLauncherRegistration,
  PoLoopLaunchersService,
  StoppableLoop,
} from '../src/schemas/loopLaunchers';
import { createPoLoopLaunchersService } from '../src/services/loopLaunchers';
import type { CalendarJson } from '../src/types/calendar';

const FIXED_TIMESTAMP = '2026-08-20T12:34:56.000Z';
const MISSING_RESOLVER = 'Expected pending launcher resolver.';
const TEST_LAUNCHER_ID = 'test.launcher';
const REJECTED_STOP_ID = 'rejected-stop';
const DUPLICATE_ID = 'duplicate';
/** The three ways an instance is released: its own stop, its registration, or the provider. */
const CLEANUP = {
  stop: (service, _registration, instanceId) => service.stop(instanceId),
  registration: (_service, registration) => registration.dispose(),
  provider: (service) => service.dispose(),
} satisfies Record<
  string,
  (service: PoLoopLaunchersService, registration: LoopLauncherRegistration, instanceId: string) => Promise<unknown>
>;
const CLEANUP_MODES = Object.keys(CLEANUP) as (keyof typeof CLEANUP)[];

let sequence = 0;

function createService(generation = `loop-test-${++sequence}`) {
  let instanceSequence = 0;
  return createPoLoopLaunchersService({
    generation,
    createInstanceId: () => `${generation}:instance:${++instanceSequence}`,
    timestamp: () => FIXED_TIMESTAMP,
  });
}

const handle = (instanceId: string, stop = vi.fn()): StoppableLoop => ({
  instanceId,
  label: 'Test loop',
  stop,
});

/** Launches a failing and a passing instance, so a bulk stop must attempt both. */
async function launchWithRejectedStop(service: PoLoopLaunchersService) {
  const failure = new Error('stop failed');
  const stops = { failing: vi.fn(async () => Promise.reject(failure)), passing: vi.fn() };
  const unsubscribes = { failing: vi.fn(), passing: vi.fn() };
  const registration = service.register({
    id: REJECTED_STOP_ID,
    source: 'test',
    label: 'Rejected stop',
    launch: async ({ instanceId }) => {
      const key = instanceId as keyof typeof stops;
      return { ...handle(instanceId, stops[key]), subscribe: () => unsubscribes[key] };
    },
  });
  for (const instanceId of Object.keys(stops)) await service.launch(REJECTED_STOP_ID, { instanceId });
  return { registration, failure, stops, unsubscribes };
}

async function expectEveryStopAttempted(
  cleanup: Promise<void>,
  { failure, stops, unsubscribes }: Awaited<ReturnType<typeof launchWithRejectedStop>>,
) {
  await expect(cleanup).rejects.toBeInstanceOf(AggregateError);
  await expect(cleanup).rejects.toHaveProperty('errors', [failure]);
  for (const mock of [...Object.values(stops), ...Object.values(unsubscribes)]) expect(mock).toHaveBeenCalledOnce();
}

const ACTION_SCHEMA = {
  type: 'object',
  properties: { message: { type: 'string' } },
  required: ['message'],
  additionalProperties: false,
};

function actionExecution(signal = new AbortController().signal): CalendarActionExecution {
  return { eventId: 'event', occurrenceId: 'occurrence', sessionId: 'session', signal };
}

describe('Calendar launcher actions', () => {
  it.each(['fallback', 'override'] as const)('uses the %s schema without requiring intervalSeconds', async (schema) => {
    const service = createService();
    const launch = vi.fn(async () => undefined);
    const runOnce = vi.fn(
      async (_input: Readonly<Record<string, CalendarJson>>, _execution: CalendarActionExecution) => ({
        summary: 'finished',
      }),
    );
    service.register({
      id: TEST_LAUNCHER_ID,
      source: 'test',
      label: 'Action',
      launch,
      runOnce,
      inputSchema:
        schema === 'fallback'
          ? ACTION_SCHEMA
          : {
              type: 'object',
              properties: { intervalSeconds: { type: 'number' } },
              required: ['intervalSeconds'],
            },
      ...(schema === 'override' ? { actionInputSchema: ACTION_SCHEMA } : {}),
    });
    const input = { message: 'hello' };
    await service.validateAction(TEST_LAUNCHER_ID, input);
    await expect(service.runOnce(TEST_LAUNCHER_ID, input, actionExecution())).resolves.toEqual({ summary: 'finished' });
    expect(runOnce).toHaveBeenCalledWith(input, {
      eventId: 'event',
      occurrenceId: 'occurrence',
      sessionId: 'session',
      signal: expect.any(AbortSignal),
    });
    expect(runOnce.mock.calls[0]?.[0]).not.toBe(input);
    expect(launch).not.toHaveBeenCalled();
    expect(service.listInstances()).toEqual([]);
    await service.dispose();
  });

  it.each<{ name: string; schema: Record<string, unknown>; input: Record<string, CalendarJson> }>([
    { name: 'wrong input', schema: ACTION_SCHEMA, input: { message: 42 } },
    { name: 'remote reference', schema: { $ref: 'https://example.invalid/schema' }, input: {} },
    { name: 'malformed schema', schema: { type: 'not-a-json-schema-type' }, input: {} },
  ])('rejects $name before calling the plugin', async ({ schema, input }) => {
    const service = createService();
    const validate = vi.fn();
    const runOnce = vi.fn(async () => ({}));
    service.register({
      id: TEST_LAUNCHER_ID,
      source: 'test',
      label: 'Action',
      launch: async () => undefined,
      actionInputSchema: schema,
      validate,
      runOnce,
    });
    await expect(service.validateAction(TEST_LAUNCHER_ID, input)).rejects.toThrow();
    await expect(service.runOnce(TEST_LAUNCHER_ID, input, actionExecution())).rejects.toThrow();
    expect(validate).not.toHaveBeenCalled();
    expect(runOnce).not.toHaveBeenCalled();
    await service.dispose();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, undefined, new Date(0)])(
    'rejects non-JSON input value %s',
    async (value) => {
      const service = createService();
      const validate = vi.fn();
      const runOnce = vi.fn(async () => ({}));
      service.register({
        id: TEST_LAUNCHER_ID,
        source: 'test',
        label: 'Action',
        launch: async () => undefined,
        actionInputSchema: { type: 'object' },
        validate,
        runOnce,
      });
      const input = { value } as unknown as Record<string, CalendarJson>;
      try {
        await expect(service.validateAction(TEST_LAUNCHER_ID, input)).rejects.toThrow();
        await expect(service.runOnce(TEST_LAUNCHER_ID, input, actionExecution())).rejects.toThrow();
        expect(validate).not.toHaveBeenCalled();
        expect(runOnce).not.toHaveBeenCalled();
      } finally {
        await service.dispose();
      }
    },
  );

  it('refuses missing launchers, runOnce, and input schemas', async () => {
    const service = createService();
    service.register({
      id: 'no-action',
      source: 'test',
      label: 'Legacy',
      inputSchema: ACTION_SCHEMA,
      launch: async () => undefined,
    });
    service.register({
      id: 'no-schema',
      source: 'test',
      label: 'No schema',
      runOnce: async () => ({}),
      launch: async () => undefined,
    });
    for (const id of ['missing', 'no-action', 'no-schema']) {
      await expect(service.validateAction(id, {})).rejects.toThrow();
      await expect(service.runOnce(id, {}, actionExecution())).rejects.toThrow();
    }
    await service.dispose();
  });

  it('awaits plugin validation at write and again at run time', async () => {
    const service = createService();
    const failure = new Error('plugin policy changed');
    const validate = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    const runOnce = vi.fn(async () => ({}));
    service.register({
      id: TEST_LAUNCHER_ID,
      source: 'test',
      label: 'Action',
      launch: async () => undefined,
      actionInputSchema: ACTION_SCHEMA,
      validate,
      runOnce,
    });
    const input = { message: 'hello' };
    await service.validateAction(TEST_LAUNCHER_ID, input);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]?.[0]).toEqual(input);
    expect(validate.mock.calls[0]?.[0]).not.toBe(input);
    await expect(service.runOnce(TEST_LAUNCHER_ID, input, actionExecution())).rejects.toBe(failure);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(runOnce).not.toHaveBeenCalled();
    await service.dispose();
  });

  it('bounds the returned summary and detaches the plugin result', async () => {
    const service = createService();
    const result = { summary: 'x'.repeat(MAX_CALENDAR_SUMMARY_LENGTH + 1), privateField: 'not public' };
    service.register({
      id: TEST_LAUNCHER_ID,
      source: 'test',
      label: 'Action',
      launch: async () => undefined,
      actionInputSchema: ACTION_SCHEMA,
      runOnce: async () => result,
    });
    const returned = await service.runOnce(TEST_LAUNCHER_ID, { message: 'hello' }, actionExecution());
    expect(returned).toEqual({ summary: 'x'.repeat(MAX_CALENDAR_SUMMARY_LENGTH) });
    result.summary = 'changed';
    expect(returned.summary).toHaveLength(MAX_CALENDAR_SUMMARY_LENGTH);
    await service.dispose();
  });

  it('propagates a plugin execution error', async () => {
    const service = createService();
    const failure = new Error('plugin failed');
    service.register({
      id: TEST_LAUNCHER_ID,
      source: 'test',
      label: 'Action',
      launch: async () => undefined,
      actionInputSchema: ACTION_SCHEMA,
      runOnce: async () => {
        throw failure;
      },
    });
    await expect(service.runOnce(TEST_LAUNCHER_ID, { message: 'hello' }, actionExecution())).rejects.toBe(failure);
    await service.dispose();
  });

  it.each(['cancel', 'registration', 'provider', 'replacement'] as const)(
    'rejects a late result after %s',
    async (cleanup) => {
      const service = createService();
      const controller = new AbortController();
      let resolveAction: ((result: CalendarActionResult) => void) | undefined;
      const deferred = new Promise<CalendarActionResult>((resolve) => {
        resolveAction = resolve;
      });
      let signal: AbortSignal | undefined;
      const registration = service.register({
        id: TEST_LAUNCHER_ID,
        source: 'test',
        label: 'Action',
        launch: async () => undefined,
        actionInputSchema: ACTION_SCHEMA,
        runOnce: async (_input, execution) => {
          signal = execution.signal;
          return deferred;
        },
      });
      const pending = service.runOnce(TEST_LAUNCHER_ID, { message: 'hello' }, actionExecution(controller.signal));
      await vi.waitFor(() => expect(signal).toBeDefined());
      if (cleanup === 'cancel') controller.abort('cancelled');
      else if (cleanup === 'provider') await service.dispose();
      else await registration.dispose();
      expect(signal?.aborted).toBe(true);
      if (cleanup === 'replacement') {
        service.register({
          id: TEST_LAUNCHER_ID,
          source: 'test',
          label: 'Replacement',
          launch: async () => undefined,
          actionInputSchema: ACTION_SCHEMA,
          runOnce: async () => ({ summary: 'new' }),
        });
      }
      if (!resolveAction) throw new Error(MISSING_RESOLVER);
      resolveAction({ summary: 'late success' });
      await expect(pending).rejects.toThrow('cancelled');
      if (cleanup === 'replacement') {
        await expect(service.runOnce(TEST_LAUNCHER_ID, { message: 'hello' }, actionExecution())).resolves.toEqual({
          summary: 'new',
        });
      }
      await service.dispose();
    },
  );
});

describe('Po loop-launchers service', () => {
  beforeEach(() => vi.clearAllMocks());

  it('tracks multiple instances under its provider generation', async () => {
    const service = createService('session-one:loop-launchers');
    const launch = vi.fn(async ({ instanceId }: LoopLaunchRequest) => handle(instanceId));
    const registration = service.register({
      id: TEST_LAUNCHER_ID,
      source: 'test',
      label: 'Test launcher',
      launch,
    });

    expect(service.generation).toBe('session-one:loop-launchers');
    expect(registration.generation).toBe('session-one:loop-launchers:launcher:1');
    await service.launch(TEST_LAUNCHER_ID, { instanceId: 'one' });
    await service.launch(TEST_LAUNCHER_ID, { instanceId: 'two' });

    expect(service.listInstances()).toEqual([
      expect.objectContaining({ instanceId: 'one', state: 'running' }),
      expect.objectContaining({ instanceId: 'two', state: 'running' }),
    ]);
    await registration.dispose();
    expect(service.listInstances()).toEqual([]);
    await service.dispose();
  });

  it('rejects duplicate launcher and instance ids', async () => {
    const service = createService();
    const registration = service.register({
      id: DUPLICATE_ID,
      source: 'first',
      label: 'First',
      launch: async ({ instanceId }) => handle(instanceId),
    });
    expect(() =>
      service.register({
        id: DUPLICATE_ID,
        source: 'second',
        label: 'Second',
        launch: async ({ instanceId }) => handle(instanceId),
      }),
    ).toThrow('already registered');
    await service.launch(DUPLICATE_ID, { instanceId: 'same' });
    await expect(service.launch(DUPLICATE_ID, { instanceId: 'same' })).rejects.toThrow('already exists');
    await registration.dispose();
    await service.dispose();
  });

  it('isolates independently owned session services', async () => {
    const first = createService('first');
    const second = createService('second');
    const registration = first.register({
      id: 'isolated',
      source: 'test',
      label: 'Isolated',
      launch: async ({ instanceId }) => handle(instanceId),
    });

    expect(first.listLaunchers()).toHaveLength(1);
    expect(second.listLaunchers()).toEqual([]);
    await expect(second.launch('isolated')).rejects.toThrow("launcher 'isolated' is unavailable");
    await registration.dispose();
    await Promise.all([first.dispose(), second.dispose()]);
  });

  it('releases cancelled reservations', async () => {
    const service = createService();
    const registration = service.register({
      id: 'cancel',
      source: 'test',
      label: 'Cancel',
      launch: async () => undefined,
    });

    await expect(service.launch('cancel', { instanceId: 'reusable' })).resolves.toBeUndefined();
    await expect(service.launch('cancel', { instanceId: 'reusable' })).resolves.toBeUndefined();
    await registration.dispose();
    await service.dispose();
  });

  it('aborts pending input and stops a handle returned late', async () => {
    const service = createService();
    let resolveLaunch: ((value: StoppableLoop) => void) | undefined;
    let request: LoopLaunchRequest | undefined;
    const stop = vi.fn();
    const registration = service.register({
      id: 'late',
      source: 'test',
      label: 'Late',
      launch: async (nextRequest) => {
        request = nextRequest;
        return new Promise<StoppableLoop>((resolve) => {
          resolveLaunch = resolve;
        });
      },
    });
    const pending = service.launch('late', { instanceId: 'pending' });
    await vi.waitFor(() => expect(request).toBeDefined());

    await service.stop('pending', 'cancel');
    expect(request?.signal.aborted).toBe(true);
    if (!resolveLaunch) throw new Error(MISSING_RESOLVER);
    const subscribe = vi.fn(() => vi.fn());
    resolveLaunch({ ...handle('pending', stop), subscribe });

    await expect(pending).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
    await registration.dispose();
    await service.dispose();
  });

  it('stops mismatched handles and removes failed cleanup entries', async () => {
    const service = createService();
    const mismatchStop = vi.fn();
    const mismatch = service.register({
      id: 'mismatch',
      source: 'test',
      label: 'Mismatch',
      launch: async () => handle('wrong', mismatchStop),
    });
    await expect(service.launch('mismatch', { instanceId: 'expected' })).rejects.toThrow('mismatched');
    expect(mismatchStop).toHaveBeenCalledOnce();
    await mismatch.dispose();

    const failure = service.register({
      id: 'failure',
      source: 'test',
      label: 'Failure',
      launch: async ({ instanceId }) =>
        handle(
          instanceId,
          vi.fn(async () => Promise.reject(new Error('cleanup failed'))),
        ),
    });
    await service.launch('failure', { instanceId: 'failure-instance' });
    await expect(service.stop('failure-instance')).rejects.toThrow('cleanup failed');
    expect(service.listInstances()).toEqual([]);
    await failure.dispose();
    await service.dispose();
  });

  it('notifies subscribers and makes unsubscription and stop idempotent', async () => {
    const service = createService();
    const stop = vi.fn();
    const registration = service.register({
      id: 'events',
      source: 'test',
      label: 'Events',
      launch: async ({ instanceId }) => handle(instanceId, stop),
    });
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    await service.launch('events', { instanceId: 'instance' });

    await expect(service.stop('instance')).resolves.toBe(true);
    await expect(service.stop('instance')).resolves.toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    unsubscribe();
    await registration.dispose();
    await service.dispose();
  });

  it.each(CLEANUP_MODES)('republishes handle changes and unsubscribes on %s', async (cleanup) => {
    const service = createService();
    let changed: (() => void) | undefined;
    let detail = 'waiting';
    const unsubscribe = vi.fn();
    const stop = vi.fn();
    const registration = service.register({
      id: 'observable',
      source: 'test',
      label: 'Observable',
      launch: async ({ instanceId }) => ({
        instanceId,
        get detail() {
          return detail;
        },
        stop,
        subscribe(listener: () => void) {
          changed = listener;
          return unsubscribe;
        },
      }),
    });
    await service.launch('observable', { instanceId: 'observed' });
    const listener = vi.fn();
    service.subscribe(listener);
    detail = 'failed: retry available';
    changed?.();
    expect(listener).toHaveBeenCalledOnce();
    expect(service.listInstances()[0]?.detail).toBe(detail);
    await CLEANUP[cleanup](service, registration, 'observed');
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    listener.mockClear();
    changed?.();
    expect(listener).not.toHaveBeenCalled();
    await registration.dispose();
    await service.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each(CLEANUP_MODES)('releases a subscription returned after synchronous %s during attachment', async (cleanup) => {
    const service = createService();
    const unsubscribe = vi.fn();
    const stop = vi.fn();
    const registration = service.register({
      id: 'race',
      source: 'test',
      label: 'Race',
      launch: async ({ instanceId }) => ({
        instanceId,
        stop,
        subscribe() {
          void CLEANUP[cleanup](service, registration, instanceId);
          return unsubscribe;
        },
      }),
    });
    await expect(service.launch('race', { instanceId: 'race' })).resolves.toBeUndefined();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    await service.dispose();
  });

  it('stops the handle when subscribing throws and releases the reservation', async () => {
    const service = createService();
    const stop = vi.fn();
    service.register({
      id: 'throws',
      source: 'test',
      label: 'Throws',
      launch: async ({ instanceId }) => ({
        instanceId,
        stop,
        subscribe() {
          throw new Error('subscription failed');
        },
      }),
    });
    await expect(service.launch('throws', { instanceId: 'throws' })).rejects.toThrow('subscription failed');
    expect(stop).toHaveBeenCalledOnce();
    expect(service.listInstances()).toEqual([]);
    await service.dispose();
  });

  it('uses injected identity and time dependencies', async () => {
    const service = createService('deterministic');
    const registration = service.register({
      id: 'available',
      source: 'test',
      label: 'Available',
      description: 'Deterministic launcher',
      launch: async ({ instanceId }) => handle(instanceId),
    });

    expect(service.listLaunchers()).toEqual([
      expect.objectContaining({ id: 'available', description: 'Deterministic launcher' }),
    ]);
    await expect(service.launch('available')).resolves.toMatchObject({
      instanceId: 'deterministic:instance:1',
      startedAt: FIXED_TIMESTAMP,
    });
    await registration.dispose();
    await service.dispose();
  });

  it('validates generation, launcher, and instance identifiers', async () => {
    expect(() =>
      createPoLoopLaunchersService({ generation: '', createInstanceId: () => 'id', timestamp: () => 'now' }),
    ).toThrow('valid generation');
    const service = createService();
    expect(() =>
      service.register({ id: '\n', source: 'test', label: 'Invalid', launch: async () => undefined }),
    ).toThrow('Invalid loop launcher id');

    const registration = service.register({
      id: 'valid',
      source: 'test',
      label: 'Valid',
      launch: async ({ instanceId }) => handle(instanceId),
    });
    await expect(service.launch('valid', { instanceId: '\u007f' })).rejects.toThrow('Invalid loop instance id');
    await registration.dispose();
    await service.dispose();
  });

  it('stops all instances when the scope provider is lost', async () => {
    const service = createService();
    const stop = vi.fn();
    const registration = service.register({
      id: 'provider-owned',
      source: 'test',
      label: 'Provider owned',
      launch: async ({ instanceId }) => handle(instanceId, stop),
    });
    await service.launch('provider-owned', { instanceId: 'one' });
    await service.launch('provider-owned', { instanceId: 'two' });

    await service.dispose('provider lost');

    expect(stop).toHaveBeenCalledTimes(2);
    expect(() => service.listLaunchers()).toThrow('disposed');
    await expect(service.launch('provider-owned')).rejects.toThrow('disposed');
    await registration.dispose();
  });

  it('makes registration and provider cleanup idempotent', async () => {
    const service = createService();
    const registration = service.register({
      id: 'idempotent',
      source: 'test',
      label: 'Idempotent',
      launch: async ({ instanceId }) => ({ instanceId, detail: 'active', stop: vi.fn() }),
    });
    await service.launch('idempotent', { instanceId: 'cleanup' });

    await service.stopAll('cleanup');
    await registration.dispose();
    await registration.dispose();
    await service.dispose();
    await service.dispose();
    await service.stopAll();
  });

  it('aborts pending launches when their registration is disposed', async () => {
    const service = createService();
    let resolveLaunch: ((value: StoppableLoop) => void) | undefined;
    let signal: AbortSignal | undefined;
    const lateStop = vi.fn();
    const registration = service.register({
      id: 'dispose-pending',
      source: 'test',
      label: 'Dispose pending',
      launch: async (request) => {
        signal = request.signal;
        return new Promise<StoppableLoop>((resolve) => {
          resolveLaunch = resolve;
        });
      },
    });
    const pending = service.launch('dispose-pending', { instanceId: 'pending-dispose' });
    await vi.waitFor(() => expect(signal).toBeDefined());

    const disposing = registration.dispose('provider shutdown');
    expect(signal?.aborted).toBe(true);
    if (!resolveLaunch) throw new Error(MISSING_RESOLVER);
    resolveLaunch(handle('pending-dispose', lateStop));

    await disposing;
    await expect(pending).resolves.toBeUndefined();
    expect(lateStop).toHaveBeenCalledOnce();
    await service.dispose();
  });

  it('attempts every owned stop and still notifies when registration disposal rejects', async () => {
    const service = createService();
    const launched = await launchWithRejectedStop(service);
    const listener = vi.fn();
    service.subscribe(listener);

    await expectEveryStopAttempted(launched.registration.dispose(), launched);

    expect(service.listLaunchers()).toEqual([]);
    expect(service.listInstances()).toEqual([]);
    // Two notifications per stopped instance, then the registration's own after both settle.
    expect(listener).toHaveBeenCalledTimes(5);
    await service.dispose();
  });

  it('attempts every stop when stopAll rejects', async () => {
    const service = createService();
    const launched = await launchWithRejectedStop(service);

    await expectEveryStopAttempted(service.stopAll(), launched);

    expect(service.listInstances()).toEqual([]);
    await launched.registration.dispose();
    await service.dispose();
  });

  it('attempts every stop and still clears listeners when provider disposal rejects', async () => {
    const service = createService();
    const launched = await launchWithRejectedStop(service);
    let resolveLaunch: ((value: undefined) => void) | undefined;
    service.register({
      id: 'pending-provider',
      source: 'test',
      label: 'Pending provider',
      launch: () =>
        new Promise<undefined>((resolve) => {
          resolveLaunch = resolve;
        }),
    });
    const pending = service.launch('pending-provider');
    const listener = vi.fn();
    service.subscribe(listener);

    await expectEveryStopAttempted(service.dispose(), launched);

    expect(() => service.listInstances()).toThrow('disposed');
    await expect(service.dispose()).resolves.toBeUndefined();
    // A launch settling after disposal still notifies, which reaches no listener once they are cleared.
    listener.mockClear();
    if (!resolveLaunch) throw new Error(MISSING_RESOLVER);
    resolveLaunch(undefined);
    await expect(pending).resolves.toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  });
});
