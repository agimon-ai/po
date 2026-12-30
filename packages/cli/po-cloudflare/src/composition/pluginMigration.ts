/** Drain each batch before retrying so a failed RPC never overlaps its retry. */
export async function reloadPluginSessions<T>(
  sessions: readonly T[],
  reload: (session: T) => Promise<void>,
): Promise<boolean> {
  const concurrency = 8;
  let successful = true;
  for (let offset = 0; offset < sessions.length; offset += concurrency) {
    const results = await Promise.allSettled(
      sessions.slice(offset, offset + concurrency).map(async (session) => reload(session)),
    );
    if (results.some((result) => result.status === 'rejected')) successful = false;
  }
  return successful;
}

/** Acknowledge a migration reload only when every session succeeded on the latest reload generation. */
export function shouldAcknowledgePluginReload(
  successful: boolean,
  capturedGeneration: number,
  currentGeneration: number,
): boolean {
  return successful && capturedGeneration === currentGeneration;
}

/** Event-driven reload coordinator for a Durable Object session. Zero timers or polling loops. */
export class EdgeReloadCoordinator {
  #incarnation = 0;
  #requestedGeneration = 0;
  #appliedGeneration = 0;
  #activeLeases = 0;
  #inFlight: Promise<void> | undefined;
  #pendingDrain = false;
  #reloader: { incarnation: number; release: () => Promise<boolean> } | undefined;

  get incarnation(): number {
    return this.#incarnation;
  }

  get requestedGeneration(): number {
    return this.#requestedGeneration;
  }

  get appliedGeneration(): number {
    return this.#appliedGeneration;
  }

  get activeLeases(): number {
    return this.#activeLeases;
  }

  get active(): boolean {
    return this.#reloader !== undefined;
  }

  isStale(): boolean {
    return this.#requestedGeneration > this.#appliedGeneration;
  }

  fence(incarnation: number, generation: number): boolean {
    return this.#incarnation === incarnation && this.#requestedGeneration === generation;
  }

  beginComposition(): { incarnation: number; bootGeneration: number } {
    const incarnation = ++this.#incarnation;
    this.#reloader = undefined;
    return { incarnation, bootGeneration: this.#requestedGeneration };
  }

  attachReloader(incarnation: number, bootGeneration: number, release: () => Promise<boolean>): boolean {
    if (this.#incarnation !== incarnation) return false;
    this.#reloader = { incarnation, release };
    if (bootGeneration > this.#appliedGeneration) this.#appliedGeneration = bootGeneration;
    return true;
  }

  detach(incarnation: number): void {
    if (this.#incarnation === incarnation) this.#reloader = undefined;
  }

  invalidate(): number {
    return ++this.#requestedGeneration;
  }

  acquireLease(onNotice?: (message: string) => void): () => void {
    this.#activeLeases++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeLeases = Math.max(0, this.#activeLeases - 1);
      if (this.#activeLeases === 0 && this.isStale()) void this.notifyIdle(onNotice);
    };
  }

  async attemptReload(onNotice?: (message: string) => void): Promise<boolean> {
    if (!this.#reloader) return false;
    this.invalidate();
    await this.notifyIdle(onNotice);
    return true;
  }

  notifyIdle(onNotice?: (message: string) => void): Promise<void> {
    if (!this.isStale() || !this.#reloader || this.#activeLeases > 0) return Promise.resolve();
    if (this.#inFlight) {
      this.#pendingDrain = true;
      return this.#inFlight;
    }
    const drain = (async () => {
      do {
        this.#pendingDrain = false;
        const reloader = this.#reloader;
        if (!reloader || !this.isStale() || this.#activeLeases > 0) break;
        const targetGeneration = this.#requestedGeneration;
        const capturedIncarnation = reloader.incarnation;
        try {
          const released = await reloader.release();
          if (this.#incarnation !== capturedIncarnation) break;
          if (released && targetGeneration > this.#appliedGeneration) this.#appliedGeneration = targetGeneration;
        } catch (error: unknown) {
          if (this.#incarnation !== capturedIncarnation) break;
          onNotice?.(`Plugin reload failed: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      } while (this.#pendingDrain && this.isStale() && this.#reloader && this.#activeLeases === 0);
    })().finally(() => {
      if (this.#inFlight === drain) this.#inFlight = undefined;
    });
    this.#inFlight = drain;
    return drain;
  }
}

export interface WorkflowRecoveryContext<TWake, TBooted> {
  dueGeneration(): Promise<number | undefined>;
  readWake(): Promise<TWake | undefined>;
  roleReady(wake: TWake): Promise<boolean>;
  isBooted(): boolean;
  ensureBooted(wake: TWake): Promise<TBooted | undefined>;
  awaitReady(booted: TBooted, wake: TWake): Promise<void>;
  renew(generation: number): Promise<void>;
  captureIncarnation(): number;
  isCurrentIncarnation(incarnation: number): boolean;
  onIssue?(phase: 'wake' | 'boot' | 'readiness' | 'renew', generation: number, error: unknown): void;
}

export type WorkflowRecoveryOutcome =
  | 'not-due'
  | 'missing-wake'
  | 'role-not-ready'
  | 'recovered'
  | 'superseded'
  | 'failed';

/**
 * Route durable workflow-recovery alarms through execution readiness while preserving alarm
 * ownership on failure and fencing stale completions by composition incarnation.
 */
export async function runFencedWorkflowRecovery<TWake, TBooted>(
  context: WorkflowRecoveryContext<TWake, TBooted>,
): Promise<WorkflowRecoveryOutcome> {
  const workflowGen = await context.dueGeneration();
  if (workflowGen === undefined) return 'not-due';
  const renewSafely = async () => {
    try {
      await context.renew(workflowGen);
    } catch (error: unknown) {
      context.onIssue?.('renew', workflowGen, error);
    }
  };
  let wake: TWake | undefined;
  try {
    wake = await context.readWake();
  } catch (error: unknown) {
    context.onIssue?.('wake', workflowGen, error);
    await renewSafely();
    return 'failed';
  }
  if (!wake) {
    await renewSafely();
    return 'missing-wake';
  }
  let incarnation = context.captureIncarnation();
  try {
    let booted: TBooted | undefined;
    if (!context.isBooted() && !(await context.roleReady(wake))) {
      await renewSafely();
      return 'role-not-ready';
    }
    booted = await context.ensureBooted(wake);
    incarnation = context.captureIncarnation();
    if (booted !== undefined) await context.awaitReady(booted, wake);
  } catch (error: unknown) {
    context.onIssue?.('boot', workflowGen, error);
    await renewSafely();
    return 'failed';
  }
  if (!context.isCurrentIncarnation(incarnation)) {
    await renewSafely();
    return 'superseded';
  }
  await renewSafely();
  return 'recovered';
}

export interface EdgeResourceIssueKey {
  readonly boundary: string;
  readonly provider: string;
  readonly resource: string;
  readonly operation: string;
  readonly affected: number;
  readonly failures: number;
}

export interface EdgeResourceIssueContext {
  readonly phase: string;
  readonly scope: string;
  readonly node: string;
  readonly generation: number;
  readonly buildId?: string;
  readonly errorName?: string;
}

export interface EdgeResourceIssueReport extends EdgeResourceIssueKey {
  readonly event: 'di.resource_issue';
  readonly phase: string;
  readonly scope: string;
  readonly node: string;
  readonly generation: number;
  readonly buildId: string;
  readonly safeFailure: string;
}

/** Match Node's typed DiResourceIssues fields using only stable, secret-free identifiers. */
export function formatEdgeResourceIssue(
  issue: EdgeResourceIssueKey,
  context: EdgeResourceIssueContext,
): EdgeResourceIssueReport {
  return Object.freeze({
    event: 'di.resource_issue',
    phase: context.phase,
    scope: context.scope,
    node: context.node,
    generation: context.generation,
    buildId: context.buildId ?? 'unknown',
    boundary: issue.boundary,
    provider: issue.provider,
    resource: issue.resource,
    operation: issue.operation,
    affected: issue.affected,
    failures: issue.failures,
    safeFailure: context.errorName ?? 'ResourceFailure',
  });
}
