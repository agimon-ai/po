import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import type { ScopedHostRegistries, ScopedProcessLease } from '@agimon-ai/po-core/serverPlugin';
import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { Effect, Semaphore } from 'effect';

import { LIVENESS_POLL_MS, TERM_GRACE_MS } from '../../constants/launcher';
import {
  COMMAND_SIDECAR_SUFFIX,
  EXIT_SIDECAR_SUFFIX,
  JSON_EXTENSION,
  SERVICE_PREFIX,
} from '../../constants/runnerRegistry';
import { RunnerRefusal } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerErrorFailure } from '../../models/runnerBoundaryFailure';
import type { IProcessControl } from '../../types/processControl';
import type {
  CompleteRunnerInput,
  IRunnerRegistry,
  RegisterRunnerInput,
  RunnerRecord,
  RunnerTerminationIntent,
} from '../../types/runnerRegistry';
import { sleepEffect, type RunnerEffects } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  toError,
  tryResolveRunnerHostPlatformFromEffects,
  type RunnerHostPlatform,
} from '../runnerPlatform';
import { isRunnerRecord } from '../runnerRecord';
import { resolveRootSessionId } from '../session';

export type ProcessRegistryPort = Pick<
  ScopedHostRegistries,
  'registerProcess' | 'releaseProcess' | 'listProcesses' | 'processStatus' | 'signalProcess'
>;

type ListenerRegistration = Readonly<{ key: string; listener: () => void }>;

// Server plugin replacement can leave an in-flight tool and its publisher on different registry instances.
const listenersBySession = new Map<string, Set<() => void>>();

export class RunnerRegistry implements IRunnerRegistry {
  private readonly subscriptions = new Set<ListenerRegistration>();
  private readonly transitions = Semaphore.makeUnsafe(1);
  private closing = false;
  private closed = false;

  private transition<T>(f: () => Promise<T>): Promise<T> {
    return this.effects
      .run(
        this.transitions.withPermit(
          Effect.tryPromise({
            try: () => {
              if (this.closing) throw new RunnerRefusal({ message: 'Runner registry is closed.' });
              return f();
            },
            catch: runnerErrorFailure,
          }),
        ),
      )
      .catch(rethrowRunnerCause);
  }

  private readonly platform: RunnerHostPlatform | undefined;

  constructor(
    private readonly effects: Pick<RunnerEffects, 'run'> & Partial<Pick<RunnerEffects, 'runSync'>>,
    private readonly paths: IRunnerPaths,
    private readonly processControl: IProcessControl,
    private readonly registry: ProcessRegistryPort | undefined,
    private readonly environment: Readonly<Record<string, string | undefined>>,
    /** Records each runner once, here where it completes, instead of in every command's host process. */
    private readonly telemetry?: Pick<PoTelemetry, 'recordEvent'>,
    platform?: RunnerHostPlatform,
  ) {
    this.platform =
      platform ?? (effects.runSync ? tryResolveRunnerHostPlatformFromEffects(effects as RunnerEffects) : undefined);
  }

  async register(input: RegisterRunnerInput): Promise<RunnerRecord> {
    return this.transition(async () => {
      const startedAt = new Date().toISOString();
      const rootSessionId = resolveRootSessionId(input.sessionId, this.environment);
      const host = requireRunnerHostPlatform(this.platform, 'RunnerRegistry.register');
      const hostPid = host.hostProcess.pid;
      const record: RunnerRecord = {
        id: input.id,
        name: input.name,
        pid: input.pid,
        command: input.command,
        cwd: input.cwd,
        logPath: input.logPath,
        interactive: input.interactive,
        sessionId: input.sessionId,
        rootSessionId,
        startedAt,
        state: 'running',
        promoted: false,
        backend: input.backend,
        ...(input.backendTarget ? { backendTarget: input.backendTarget } : {}),
        ...(input.environmentBinding
          ? {
              environmentBinding: {
                profileId: input.environmentBinding.profileId,
                generation: input.environmentBinding.generation,
              },
            }
          : {}),
        hostPid,
      };
      if (this.registry) {
        const { leaseId, generation } = await this.registry.registerProcess({
          resourceKey: SERVICE_PREFIX + input.id,
          pid: input.pid,
          commandSummary: input.name,
          durable: true,
          metadata: { ...record, repositoryPath: await this.paths.repositoryPath() },
        });
        record.processLease = { leaseId, generation };
      }
      try {
        await this.writeRecord(record);
      } catch (error) {
        if (record.processLease) await this.registry?.releaseProcess(record.processLease);
        throw error;
      }
      this.notify(record.sessionId);
      return record;
    });
  }

  async list(): Promise<RunnerRecord[]> {
    // Standalone CLI invocations share session history, not a host database or grant.
    if (!this.registry) return (await this.listAll()).filter((record) => record.state === 'running');
    const repository = await this.paths.repositoryPath();
    return (await this.registry.listProcesses())
      .filter(
        (record) => record.resourceKey.startsWith(SERVICE_PREFIX) && record.metadata?.repositoryPath === repository,
      )
      .map(toRunnerRecord);
  }

  async listBySession(sessionId: string): Promise<RunnerRecord[]> {
    const records = this.registry
      ? await this.list()
      : (await this.listAll(sessionId)).filter((record) => record.state === 'running');
    return records.filter((record) => record.sessionId === sessionId);
  }

  async listByRootSession(rootSessionId: string): Promise<RunnerRecord[]> {
    const records = await this.list();
    return records.filter((record) => (record.rootSessionId ?? record.sessionId) === rootSessionId);
  }

  async listAll(sessionId?: string): Promise<RunnerRecord[]> {
    const host = requireRunnerHostPlatform(this.platform, 'RunnerRegistry.listAll');
    await this.paths.ensureDirectories(sessionId);
    const records: RunnerRecord[] = [];
    const directory = this.paths.stateDirectory(sessionId);
    const listed = await host.fs.listDir(directory, BACKGROUND_CONTEXT);
    if (!listed.ok) throw toError(listed.error);
    for (const entry of listed.value) {
      if (!isPrimaryMetadataEntry(entry.name)) continue;
      const read = await host.fs.readTextFile(entry.path, BACKGROUND_CONTEXT);
      if (!read.ok) {
        // Cleanup can remove a completed run between listing and reading it.
        if (read.error.code === 'not_found') continue;
        emitRunnerWarning(host, `Could not read runner metadata ${entry.name}: ${read.error.message}`);
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(read.value);
        if (isRunnerRecord(parsed)) records.push(parsed);
      } catch (error) {
        emitRunnerWarning(host, `Could not read runner metadata ${entry.name}: ${String(error)}`);
      }
    }
    return records.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  }

  async get(id: string, sessionId?: string): Promise<RunnerRecord | undefined> {
    const host = requireRunnerHostPlatform(this.platform, 'RunnerRegistry.get');
    const target = this.paths.statePathFor(id, sessionId);
    const read = await host.fs.readTextFile(target, BACKGROUND_CONTEXT);
    if (!read.ok) {
      if (read.error.code === 'not_found') return undefined;
      emitRunnerWarning(host, `Could not read runner metadata ${host.path.basename(target)}: ${read.error.message}`);
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(read.value);
      if (!isRunnerRecord(parsed) || parsed.id !== id) {
        emitRunnerWarning(host, `Could not read runner metadata ${host.path.basename(target)}: invalid runner record`);
        return undefined;
      }
      return parsed;
    } catch (error) {
      emitRunnerWarning(host, `Could not read runner metadata ${host.path.basename(target)}: ${String(error)}`);
      return undefined;
    }
  }

  async acknowledgeWake(id: string, sessionId: string): Promise<void> {
    await this.transition(async () => {
      const record = await this.get(id, sessionId);
      if (record?.state !== 'completed' || !record.wakePending) return;
      await this.writeRecord({ ...record, wakePending: false });
    });
  }

  async markPromoted(id: string, wakePending = false): Promise<RunnerRecord | undefined> {
    return this.transition(async () => {
      const record = await this.get(id);
      // A fast exit can reach disk between starting the monitor and promotion.
      if (!record || record.promoted || (record.state === 'completed' && !wakePending)) return record;
      const promoted = { ...record, promoted: true, wakePending };
      await this.writeRecord(promoted);
      this.notify(promoted.sessionId);
      return promoted;
    });
  }

  async requestTermination(
    id: string,
    intent: RunnerTerminationIntent | undefined,
    sessionId?: string,
  ): Promise<RunnerRecord | undefined> {
    return this.transition(async () => {
      const record = await this.get(id, sessionId);
      if (!record || record.state === 'completed') return record;
      const host = requireRunnerHostPlatform(this.platform, 'RunnerRegistry.requestTermination');
      const target = this.terminationPath(record.id, record.sessionId);
      if (!intent) {
        getOrThrow(await host.fs.remove(target, { force: true }, BACKGROUND_CONTEXT));
        return record;
      }
      // External callers write only the intent, not a potentially stale runner snapshot.
      const temporary = `${target}.${crypto.randomUUID()}.tmp`;
      const payload = JSON.stringify(intent);
      if (host.fs.writeFileWithOptions) {
        getOrThrow(await host.fs.writeFileWithOptions(temporary, payload, { mode: 0o600 }, BACKGROUND_CONTEXT));
      } else {
        getOrThrow(await host.fs.writeFile(temporary, payload, BACKGROUND_CONTEXT));
        if (host.fs.setMode) getOrThrow(await host.fs.setMode(temporary, 0o600, BACKGROUND_CONTEXT));
      }
      try {
        if (host.fs.linkFile) {
          const linked = await host.fs.linkFile(temporary, target, BACKGROUND_CONTEXT);
          if (!linked.ok && linked.error.code !== 'already_exists') throw toError(linked.error);
        } else if (host.hostRuntime.localFiles?.linkExclusive) {
          try {
            await host.hostRuntime.localFiles.linkExclusive(temporary, target);
          } catch (error) {
            if ((error as { code?: string }).code !== 'EEXIST') throw error;
          }
        } else {
          throw new Error('RunnerRegistry.requestTermination requires exclusive hardlink support.');
        }
      } finally {
        await host.fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT);
      }
      return { ...record, terminationIntent: (await this.readTermination(record)) ?? intent };
    });
  }

  private terminationPath(id: string, sessionId: string): string {
    return `${this.paths.statePathFor(id, sessionId)}.stop`;
  }

  private async readTermination(record: RunnerRecord): Promise<RunnerTerminationIntent | undefined> {
    const host = requireRunnerHostPlatform(this.platform, 'RunnerRegistry.readTermination');
    const read = await host.fs.readTextFile(this.terminationPath(record.id, record.sessionId), BACKGROUND_CONTEXT);
    if (!read.ok) {
      if (read.error.code === 'not_found') return record.terminationIntent;
      throw toError(read.error);
    }
    return JSON.parse(read.value) as RunnerTerminationIntent;
  }

  async complete(id: string, outcome: CompleteRunnerInput, sessionId?: string): Promise<RunnerRecord | undefined> {
    return this.transition(async () => {
      const persisted = await this.get(id, sessionId);
      if (persisted?.state === 'completed') {
        await this.releaseRecord(persisted);
        return persisted;
      }
      const active = await this.list();
      const record =
        persisted ??
        active.find(
          (candidate) => candidate.id === id && (sessionId === undefined || candidate.sessionId === sessionId),
        );
      if (!record) {
        const belongsToAnotherSession =
          sessionId !== undefined &&
          active.some((candidate) => candidate.id === id && candidate.sessionId !== sessionId);
        if (!belongsToAnotherSession) await this.release(id, sessionId);
        return undefined;
      }
      const terminationIntent = await this.readTermination(record);
      const completed: RunnerRecord = {
        ...record,
        state: 'completed',
        exit: {
          ...outcome,
          ...(outcome.signal !== null && outcome.terminationReason === undefined && terminationIntent === undefined
            ? { terminationReason: 'external_signal' as const }
            : {}),
          ...terminationIntent,
          finishedAt: new Date().toISOString(),
        },
      };
      await this.writeRecord(completed);
      await this.recordFinished(completed);
      await this.releaseRecord(completed);
      return completed;
    });
  }

  async release(id: string, sessionId?: string): Promise<void> {
    const record =
      (await this.get(id, sessionId)) ??
      (await this.list()).find(
        (candidate) => candidate.id === id && (sessionId === undefined || candidate.sessionId === sessionId),
      );
    if (record && (sessionId === undefined || record.sessionId === sessionId)) await this.releaseRecord(record);
  }

  private async releaseRecord(record: RunnerRecord): Promise<void> {
    if (this.registry && record.processLease) {
      const { leaseId, generation } = record.processLease;
      await this.registry.releaseProcess({ leaseId, generation });
    }
    this.notify(record.sessionId);
  }

  async processAlive(record: RunnerRecord): Promise<boolean> {
    if (!record.processLease) return this.processControl.isAlive(record.pid);
    if (!this.registry) throw new Error('A host registry is required to verify a leased runner.');
    return this.registry.processStatus(record.processLease);
  }

  async stopLeasedProcess(record: RunnerRecord): Promise<boolean> {
    if (!record.processLease || !this.registry) return false;
    // The supervisor escalates its own children. Never retry a denied signal by PID.
    if (!(await this.registry.signalProcess(record.processLease, 'SIGTERM'))) return !(await this.processAlive(record));
    const deadline = Date.now() + TERM_GRACE_MS;
    while (await this.processAlive(record)) {
      if (Date.now() >= deadline) return false;
      await this.effects.run(sleepEffect(LIVENESS_POLL_MS));
    }
    return true;
  }

  async pruneDead(): Promise<string[]> {
    const dead: RunnerRecord[] = [];
    for (const record of await this.list()) if (!(await this.processAlive(record))) dead.push(record);
    for (const record of dead) {
      await this.complete(record.id, { reason: 'backend_lost', code: null, signal: null }, record.sessionId);
    }
    return dead.map((record) => record.id);
  }

  subscribe(listener: () => void, sessionId: string): () => void {
    const subscribed = (): void => listener();
    const registration = { key: this.subscriptionKey(sessionId), listener: subscribed };
    const listeners = listenersBySession.get(registration.key) ?? new Set<() => void>();
    listeners.add(subscribed);
    listenersBySession.set(registration.key, listeners);
    this.subscriptions.add(registration);
    return () => this.removeSubscription(registration);
  }

  drain(): Promise<void> {
    this.closing = true;
    return this.effects.run(this.transitions.withPermit(Effect.void));
  }

  close(): void {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    for (const registration of this.subscriptions) this.removeSubscription(registration);
  }

  private notify(sessionId: string): void {
    for (const listener of listenersBySession.get(this.subscriptionKey(sessionId)) ?? []) {
      try {
        listener();
      } catch (error) {
        emitRunnerWarning(this.platform, `Runner registry listener failed: ${String(error)}`);
      }
    }
  }

  private async recordFinished(record: RunnerRecord): Promise<void> {
    const { exit } = record;
    if (!this.telemetry || !exit) return;
    try {
      await this.telemetry.recordEvent('po_runner.process_finished', {
        outcome: exit.reason,
        'runner.backend': record.backend,
        ...(exit.code === null ? {} : { 'runner.exit_code': exit.code }),
        ...(exit.signal ? { 'runner.signal': exit.signal } : {}),
        ...(exit.terminationReason ? { 'runner.termination_reason': exit.terminationReason } : {}),
        duration_ms: Date.parse(exit.finishedAt) - Date.parse(record.startedAt),
      });
    } catch (error) {
      emitRunnerWarning(this.platform, `Could not record runner telemetry: ${String(error)}`);
    }
  }

  private removeSubscription(registration: ListenerRegistration): void {
    const listeners = listenersBySession.get(registration.key);
    listeners?.delete(registration.listener);
    if (listeners?.size === 0) listenersBySession.delete(registration.key);
    this.subscriptions.delete(registration);
  }

  private subscriptionKey(sessionId: string): string {
    const stateDir = this.paths.stateDirectory(sessionId);
    const resolved = this.platform ? this.platform.path.resolve(stateDir) : stateDir;
    return JSON.stringify([resolved, sessionId]);
  }

  private async writeRecord(record: RunnerRecord): Promise<void> {
    const host = requireRunnerHostPlatform(this.platform, 'RunnerRegistry.writeRecord');
    await this.paths.ensureDirectories(record.sessionId);
    const target = this.paths.statePathFor(record.id, record.sessionId);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    getOrThrow(await host.fs.writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, BACKGROUND_CONTEXT));
    getOrThrow(await host.fs.renameFile(temporary, target, BACKGROUND_CONTEXT));
  }
}

function toRunnerRecord(record: ScopedProcessLease): RunnerRecord {
  const { leaseId, generation, pid, metadata } = record;
  const runner = { ...metadata, pid, processLease: { leaseId, generation } };
  if (!isRunnerRecord(runner)) throw new Error('Invalid runner lease metadata');
  return runner;
}

function isPrimaryMetadataEntry(entry: string): boolean {
  return (
    entry.endsWith(JSON_EXTENSION) && !entry.endsWith(COMMAND_SIDECAR_SUFFIX) && !entry.endsWith(EXIT_SIDECAR_SUFFIX)
  );
}
