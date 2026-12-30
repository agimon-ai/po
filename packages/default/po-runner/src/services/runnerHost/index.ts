import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { RunnerLaunchOperations } from '@agimon-ai/po-session/runnerLaunch';

import { LIVENESS_POLL_MS, TERM_GRACE_MS } from '../../constants/launcher';
import { SERVICE_PREFIX } from '../../constants/runnerRegistry';
import type { IClock } from '../../types/clock';
import type { IProcessControl } from '../../types/processControl';
import { NodeProcessControl } from '../processControl';
import { type RunnerEffects, sleepEffect } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';
import { requireRunnerHostPlatform, toError, type RunnerHostPlatform } from '../runnerPlatform';
import { isRunnerRecord } from '../runnerRecord';
import type { ProcessRegistryPort } from '../runnerRegistry';
import type { RunnerHostTeardown } from '../runnerTeardown';
import type { RunnerHost, RunnerHostOptions, RunnerHostSession } from './type';

export type { RunnerHost, RunnerHostOptions, RunnerHostSession } from './type';

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs `pass` again `ms` after the previous pass finished, so two passes never overlap. */
function repeat(clock: IClock, ms: number, pass: () => Promise<void>): { stop(): Promise<void> } {
  let stopped = false;
  let cancel: (() => void) | undefined;
  let running: Promise<void> | undefined;
  const arm = (): void => {
    cancel = clock.after(ms, () => {
      cancel = undefined;
      running = pass().finally(() => {
        running = undefined;
        if (!stopped) arm();
      });
    });
  };
  arm();
  return {
    async stop() {
      stopped = true;
      cancel?.();
      await running;
    },
  };
}

/**
 * The housekeeping every session running one po-runner build in one hub shares.
 *
 * A session used to open its own registry connection and arm its own status poll and history
 * sweep, and each sweep walked the whole runner store. Here one loop refreshes the attached sessions
 * one at a time, one sweep per store spares every attached session at once, and runners a crashed
 * server left behind are reclaimed once rather than at every session start.
 */
export function createRunnerHost(options: RunnerHostOptions): RunnerHost {
  const sessions = new Set<RunnerHostSession>();
  // One entry object per registration, so an unregister can tell its own registration from a replacement.
  const owners = new Map<string, { readonly launch: RunnerLaunchOperations }>();
  let closed = false;
  let reclaiming: Promise<void> | undefined;
  let sweeping: Promise<void> | undefined;

  const refreshAll = async (): Promise<void> => {
    // A Set skips what is deleted mid-pass, so a session detached during a pass is not refreshed after.
    for (const session of sessions) {
      if (closed) return;
      try {
        await session.refresh();
      } catch (error) {
        options.onWarning(`Could not refresh po-runner session ${session.sessionId}: ${describe(error)}`);
      }
    }
  };

  const sweepAll = (): Promise<void> => {
    sweeping ??= (async () => {
      try {
        const byStore = new Map<string, RunnerHostSession[]>();
        for (const session of sessions) {
          const store = session.paths.storeDirectory();
          byStore.set(store, [...(byStore.get(store) ?? []), session]);
        }
        for (const group of byStore.values()) {
          const [first] = group;
          if (closed || first === undefined) return;
          const live = new Set(group.map((session) => session.sessionId));
          const now = options.clock.now();
          const result = first.paths.sweepHistoryAsync
            ? await first.paths.sweepHistoryAsync(first.historyTtlMs, now, live)
            : await first.paths.sweepHistory(first.historyTtlMs, now, live);
          for (const error of result.errors) options.onWarning(error);
        }
      } catch (error) {
        options.onWarning(`Could not sweep po-runner history: ${describe(error)}`);
      }
    })().finally(() => {
      sweeping = undefined;
    });
    return sweeping;
  };

  const polling = repeat(options.clock, options.statusPollMs, refreshAll);
  const sweeper = repeat(options.clock, options.historySweepMs, sweepAll);
  return {
    processRegistry: options.processRegistry,
    attach(session) {
      if (closed) throw new Error('The po-runner host is disposed.');
      sessions.add(session);
      if (reclaiming === undefined) {
        // Once per host: runners and history a crashed server left behind belong to no session.
        reclaiming = session
          .reclaimOrphans()
          .catch((error: unknown) => options.onWarning(`Could not reclaim orphaned runners: ${describe(error)}`));
        void sweepAll();
      }
      return () => {
        sessions.delete(session);
      };
    },
    registerOwner(sessionId, launch) {
      if (closed) throw new Error('The po-runner host is disposed.');
      const registration = { launch };
      owners.set(sessionId, registration);
      return () => {
        if (owners.get(sessionId) === registration) owners.delete(sessionId);
      };
    },
    getOwner: (sessionId) => owners.get(sessionId)?.launch,
    async dispose() {
      if (closed) return;
      closed = true;
      sessions.clear();
      owners.clear();
      await Promise.all([polling.stop(), sweeper.stop(), reclaiming, sweeping]);
    },
  };
}

/** Release exact session records before deleting files. An observer also fences the owner generation. */
export async function cleanupRunnerSession(input: {
  readonly sessionId: string;
  readonly paths: IRunnerPaths;
  readonly processRegistry: ProcessRegistryPort | undefined;
  readonly ownerPid?: number;
  readonly generation?: string;
  readonly processControl?: IProcessControl;
  readonly platform?: RunnerHostPlatform;
  readonly teardown?: RunnerHostTeardown;
  readonly effects?: RunnerEffects;
}): Promise<void> {
  const host = requireRunnerHostPlatform(input.platform, 'cleanupRunnerSession');
  const marker = host.path.join(input.paths.stateDirectory(input.sessionId), '.owner');
  const ownsDirectory = async (): Promise<boolean> => {
    if (input.generation === undefined) return true;
    const read = await host.fs.readTextFile(marker, BACKGROUND_CONTEXT);
    if (!read.ok) {
      if (read.error.code === 'not_found') return false;
      throw toError(read.error);
    }
    return read.value === input.generation;
  };
  if (!(await ownsDirectory())) return;
  const repository = await input.paths.repositoryPath();
  const records = (await input.processRegistry?.listProcesses()) ?? [];
  const owned = records.filter(
    (record) =>
      record.resourceKey.startsWith(SERVICE_PREFIX) &&
      record.metadata?.repositoryPath === repository &&
      record.metadata.sessionId === input.sessionId &&
      (input.ownerPid === undefined || record.metadata.hostPid === input.ownerPid),
  );
  // The detached observer has no grant. Wait for the supervisors from history;
  // durable dead leases are reconciled by the next host, never by an unscoped child.
  const observed: number[] = [];
  if (!input.processRegistry) {
    const entries = await host.fs.listDir(input.paths.stateDirectory(input.sessionId), BACKGROUND_CONTEXT);
    if (!entries.ok && entries.error.code !== 'not_found') throw toError(entries.error);
    for (const entry of entries.ok ? entries.value : []) {
      if (!entry.name.endsWith('.json')) continue;
      const read = await host.fs.readTextFile(entry.path, BACKGROUND_CONTEXT);
      if (!read.ok) {
        if (read.error.code === 'not_found') continue;
        throw toError(read.error);
      }
      let record: unknown;
      try {
        record = JSON.parse(read.value);
      } catch {
        continue;
      }
      if (
        isRunnerRecord(record) &&
        record.state === 'running' &&
        record.sessionId === input.sessionId &&
        (input.ownerPid === undefined || record.hostPid === input.ownerPid)
      )
        observed.push(record.pid);
    }
  }
  const control =
    input.teardown !== undefined &&
    (input.processControl === undefined || input.processControl instanceof NodeProcessControl)
      ? input.teardown.createOwnedProcessControl(new Set([...observed, ...owned.map((record) => record.pid)]))
      : (input.processControl ?? new NodeProcessControl(host));
  const deadline = Date.now() + TERM_GRACE_MS + LIVENESS_POLL_MS * 2;
  // The lifeline tells supervisors to stop their detached child groups. Do not kill a
  // still-live supervisor and release its row while it is performing that cleanup.
  const stillAlive = async () => {
    if (observed.some((pid) => control.isAlive(pid))) return true;
    for (const { leaseId, generation } of owned)
      if (await input.processRegistry?.processStatus({ leaseId, generation })) return true;
    return false;
  };
  while (await stillAlive()) {
    if (!(await ownsDirectory())) return;
    if (Date.now() >= deadline) throw new Error(`Runner processes in session ${input.sessionId} did not exit.`);
    if (!input.effects) throw new Error('cleanupRunnerSession requires a Runner scope.');
    await input.effects.run(sleepEffect(LIVENESS_POLL_MS));
  }
  for (const record of owned) {
    if (!(await ownsDirectory())) return;
    const { leaseId, generation } = record;
    if (!(await input.processRegistry?.releaseProcess({ leaseId, generation })))
      throw new Error('Runner cleanup refused a stale lease');
  }
  if (await ownsDirectory()) {
    if (input.teardown !== undefined && input.generation !== undefined) {
      await input.teardown.removeOwnedGenerationDirectory(input.sessionId, input.generation);
    } else {
      await input.paths.removeSessionFiles?.(input.sessionId, input.generation);
    }
  }
}
