import type {
  PoRunnerLaunchService,
  RunnerLaunchInput,
  RunnerLaunchOperations,
  RunnerView,
} from '@agimon-ai/po-session/runnerLaunch';

import type { IBashRunService } from '../../types/bashRunService';
import type { IRunnerRegistry, RunnerRecord } from '../../types/runnerRegistry';
import type { RunnerOperations } from '../runnerOperations';

export { PO_RUNNER_LAUNCH_CONTRACT, PO_RUNNER_LAUNCH_SERVICE } from '@agimon-ai/po-session/runnerLaunch';

interface RunnerLaunchOptions {
  sessionId: string;
  /** The session whose runners `forOwner()` reaches: the workflow owner the host trusts, else `sessionId`. */
  ownerSessionId: string;
  /** Looks up a session's registered local launch. Called on every routed call, never cached. */
  getOwner(sessionId: string): RunnerLaunchOperations | undefined;
  runService: IBashRunService;
  registry: Pick<IRunnerRegistry, 'get' | 'listAll' | 'subscribe'>;
  operations: Pick<RunnerOperations, 'stop' | 'logs'>;
  ensureSession(sessionId: string): Promise<void>;
  watchRunner(id: string): void;
  assertAvailable(): void;
}

function validate(input: RunnerLaunchInput): void {
  if (
    !input ||
    !Array.isArray(input.command) ||
    input.command.length !== 1 ||
    typeof input.command[0] !== 'string' ||
    !input.command[0].trim()
  )
    throw new Error('command must contain exactly one nonempty shell command.');
  if (typeof input.name !== 'string' || !input.name.trim() || typeof input.cwd !== 'string' || !input.cwd.trim())
    throw new Error('name and cwd must be nonempty strings.');
  if (input.wakeOnExit !== undefined && typeof input.wakeOnExit !== 'boolean')
    throw new Error('wakeOnExit must be boolean.');
  if (
    input.env !== undefined &&
    (typeof input.env !== 'object' ||
      input.env === null ||
      Array.isArray(input.env) ||
      Object.entries(input.env).some(
        ([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || typeof value !== 'string' || value.includes('\0'),
      ))
  )
    throw new Error('env must be a record of valid environment names and string values without NUL.');
}

/** Routes packages into the same registry, lifeline and notices as ordinary bash runners. */
export function createRunnerLaunch(
  options: RunnerLaunchOptions,
): PoRunnerLaunchService & { forOwner(): RunnerLaunchOperations; dispose(): Promise<void> } {
  let closing = false;
  const lifetime = new AbortController();
  const pending = new Set<Promise<RunnerView>>();
  const subscriptions = new Set<() => void>();
  const assertAvailable = () => {
    if (closing) throw new Error('Runner launch service is disposed.');
    options.assertAvailable();
  };
  const track = (launch: Promise<RunnerView>): Promise<RunnerView> => {
    pending.add(launch);
    void launch.finally(() => pending.delete(launch)).catch(() => undefined);
    return launch;
  };
  const subscribed = (unsubscribe: () => void): (() => void) => {
    const dispose = () => {
      if (!subscriptions.delete(dispose)) return;
      unsubscribe();
    };
    subscriptions.add(dispose);
    return dispose;
  };
  const view = (record: RunnerRecord): RunnerView => {
    if (record.sessionId !== options.sessionId || record.backend !== 'native')
      throw new Error('Runner is not a native runner owned by this session.');
    return structuredClone({
      id: record.id,
      name: record.name,
      pid: record.pid,
      cwd: record.cwd,
      logPath: record.logPath,
      state: record.state,
      backend: 'native',
      ...(record.exit ? { exit: record.exit } : {}),
    });
  };
  const get = async (id: string) => {
    assertAvailable();
    const record = await options.registry.get(id, options.sessionId);
    assertAvailable();
    return record ? view(record) : undefined;
  };
  const required = async (id: string) => {
    const record = await get(id);
    if (!record) throw new Error(`No native runner with id ${id} in this session.`);
    return record;
  };
  const start = async (input: RunnerLaunchInput, signal?: AbortSignal): Promise<RunnerView> => {
    assertAvailable();
    signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    validate(input);
    // Do not retain mutable arguments supplied by a package caller across awaits.
    const admitted = structuredClone(input);
    await options.ensureSession(options.sessionId);
    assertAvailable();
    signal?.throwIfAborted();
    const result = await options.runService.run({
      command: admitted.command[0],
      name: admitted.name,
      cwd: admitted.cwd,
      ...(admitted.env ? { env: admitted.env } : {}),
      sessionId: options.sessionId,
      backend: 'native',
      background: true,
      wakeOnExit: admitted.wakeOnExit === true,
      ...(signal ? { signal } : {}),
    });
    if (result.kind === 'failed') throw new Error(result.error);
    if (result.kind !== 'promoted' || result.backend !== 'native')
      throw new Error('Native runner failed to enter supervision.');
    // Shutdown drains starts before disposing the registry, including launches already in flight.
    if (closing || signal?.aborted) {
      await options.operations.stop(result.id, 'launch cancelled');
      throw new Error('Native runner launch was cancelled.');
    }
    assertAvailable();
    const launched = await required(result.id);
    // A release that lands while the view is read is still before handoff, so the runner must not leak.
    if (closing || signal?.aborted) {
      await options.operations.stop(result.id, 'launch cancelled');
      throw new Error('Native runner launch was cancelled.');
    }
    if (admitted.wakeOnExit) options.watchRunner(result.id);
    return launched;
  };
  // The owner is resolved on every call and only from the trusted `ownerSessionId`, so a caller can neither
  // name another session nor keep a handle to an owner that has since closed or been replaced.
  const owner = (): RunnerLaunchOperations => {
    assertAvailable();
    const target = options.getOwner(options.ownerSessionId);
    if (!target) throw new Error('owner unavailable');
    return target;
  };
  const routed: RunnerLaunchOperations = {
    start(input, signal) {
      return track(
        (async () => {
          assertAvailable();
          // Releasing this session cancels its own calls still before handoff; it never touches the owner launch.
          signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
          signal.throwIfAborted();
          validate(input);
          // Routed runners never wake this session's agent; the owner's launch tracks the call for its own drain.
          return owner().start({ ...input, wakeOnExit: false }, signal);
        })(),
      );
    },
    async get(id) {
      return owner().get(id);
    },
    async list() {
      return owner().list();
    },
    async stop(id, reason) {
      return owner().stop(id, reason);
    },
    async logs(id, input) {
      return owner().logs(id, input);
    },
    onChange(listener) {
      return subscribed(
        owner().onChange(() => {
          if (!closing) listener();
        }),
      );
    },
  };
  return {
    start(input, signal) {
      return track(start(input, signal));
    },
    forOwner: () => routed,
    get,
    async list() {
      assertAvailable();
      const records = await options.registry.listAll(options.sessionId);
      assertAvailable();
      return records.filter((record) => record.backend === 'native').map(view);
    },
    async stop(id, reason) {
      await required(id);
      await options.operations.stop(id, reason, assertAvailable);
      return required(id);
    },
    async logs(id, input) {
      await required(id);
      return (await options.operations.logs(id, { lines: input?.tail ?? 200 }, assertAvailable)).text;
    },
    onChange(listener) {
      assertAvailable();
      return subscribed(
        options.registry.subscribe(() => {
          if (!closing) listener();
        }, options.sessionId),
      );
    },
    async dispose() {
      closing = true;
      lifetime.abort();
      const failures: unknown[] = [];
      for (const dispose of subscriptions) {
        try {
          dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      // Subscription failures must not let runtime cleanup race a still-promoting launch.
      await Promise.allSettled(pending);
      if (failures.length === 1) {
        const [failure] = failures;
        throw failure instanceof Error ? failure : new Error('Runner subscription cleanup failed.', { cause: failure });
      }
      if (failures.length > 1) throw new AggregateError(failures, 'Runner subscription cleanup failed.');
    },
  };
}
