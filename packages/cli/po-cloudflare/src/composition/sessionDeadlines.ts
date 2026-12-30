import { DoDeadlines, setSlot } from './doDeadlines';
import { defaultEdgeLogger } from './edgeLogger';

export type SessionDeadline =
  | 'purge'
  | 'computer'
  | 'subagent-expiry'
  | 'runner-prune'
  | 'ledger-flush'
  | 'workspace-sync'
  | 'transfer-recovery'
  | 'artifact-recovery'
  | 'workflow-recovery'
  // po-assistant-terminology: ignore - persisted DO alarm name
  | 'bot-wake'
  | 'agent-wake'
  | 'touchpoint-retry'
  | 'autocompact-idle';
/** Slots that dispatch work and keep retrying with backoff until it succeeds. */
export type RetriedSessionDeadline = 'touchpoint-retry' | 'autocompact-idle';
export const DEADLINE_RETRY_BASE_MS = 5_000;
export const DEADLINE_RETRY_MAX_MS = 300_000;
const DEADLINE_ATTEMPTS_KEY = 'po-session-deadline-attempts';
const WORKFLOW_RUNS_KEY = 'po-workflow-active-runs';
const WORKFLOW_RECOVERY_MS = 30_000;

export class SessionDeadlines {
  readonly #deadlines: DoDeadlines;

  constructor(readonly storage: DurableObjectStorage) {
    this.#deadlines = new DoDeadlines(storage);
  }

  set(name: SessionDeadline, at: number | undefined): Promise<void> {
    return this.#deadlines.reconcile({ [name]: at ?? null });
  }

  /** A writer invalidates in-flight cleanup without postponing recovery under continuous load. */
  armBy(name: SessionDeadline, at: number): Promise<void> {
    return this.#deadlines.update((state) => {
      setSlot(state, name, Math.min(state.slots[name]?.at ?? at, at));
    });
  }

  cancelAll(): Promise<void> {
    return this.#deadlines.cancelAll();
  }

  clearIfGen(name: SessionDeadline, gen: number): Promise<boolean> {
    return this.#deadlines.clearIfGen(name, gen);
  }

  /** Durable alarms, not repeating timers, keep active workflows recoverable after eviction. */
  workflowRun(runId: string, active: boolean): Promise<void> {
    return this.#deadlines.update(async (state, tx) => {
      const runs = new Set((await tx.get<string[]>(WORKFLOW_RUNS_KEY)) ?? []);
      if (active) runs.add(runId);
      else runs.delete(runId);
      await tx.put(WORKFLOW_RUNS_KEY, [...runs]);
      if (!runs.size) delete state.slots['workflow-recovery'];
      else if (!state.slots['workflow-recovery'])
        setSlot(state, 'workflow-recovery', Date.now() + WORKFLOW_RECOVERY_MS);
    });
  }

  async get(name: SessionDeadline): Promise<number | undefined> {
    return (await this.#deadlines.get(name))?.at;
  }

  async generation(name: SessionDeadline): Promise<number | undefined> {
    return (await this.#deadlines.get(name))?.gen;
  }

  replaceIfGen(name: SessionDeadline, gen: number | undefined, at: number | undefined): Promise<boolean> {
    return this.#deadlines.update((state) => {
      if (state.slots[name]?.gen !== gen) return false;
      if (at === undefined) delete state.slots[name];
      else setSlot(state, name, at);
      return true;
    });
  }

  async dueGeneration(name: SessionDeadline): Promise<number | undefined> {
    const slot = await this.#deadlines.get(name);
    return slot && slot.at <= Date.now() ? slot.gen : undefined;
  }

  async due(name: SessionDeadline): Promise<boolean> {
    return (await this.dueGeneration(name)) !== undefined;
  }

  renewWorkflows(gen: number): Promise<void> {
    return this.#deadlines.update(async (state, tx) => {
      if (state.slots['workflow-recovery']?.gen !== gen) return;
      const runs = await tx.get<string[]>(WORKFLOW_RUNS_KEY);
      if (runs?.length) setSlot(state, 'workflow-recovery', Date.now() + WORKFLOW_RECOVERY_MS);
      else delete state.slots['workflow-recovery'];
    });
  }

  /** Dispatch outside the transaction. Only the captured generation owns completion and backoff. */
  async retry(name: RetriedSessionDeadline, dispatch: (() => Promise<void>) | undefined): Promise<boolean> {
    const gen = await this.dueGeneration(name);
    if (gen === undefined) return false;
    let success = false;
    try {
      if (!dispatch) throw new Error('No handler for ' + name);
      await dispatch();
      success = true;
    } catch (error) {
      defaultEdgeLogger.warn(`[po-session] ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.#deadlines.update(async (state, tx) => {
      if (state.slots[name]?.gen !== gen) return;
      const attempts = (await tx.get<Partial<Record<string, number>>>(DEADLINE_ATTEMPTS_KEY)) ?? {};
      if (success) {
        delete attempts[name];
        delete state.slots[name];
      } else {
        const attempt = (attempts[name] ?? 0) + 1;
        attempts[name] = attempt;
        const delay = Math.min(DEADLINE_RETRY_BASE_MS * 2 ** (attempt - 1), DEADLINE_RETRY_MAX_MS);
        setSlot(state, name, Date.now() + delay);
      }
      await tx.put(DEADLINE_ATTEMPTS_KEY, attempts);
    });
    return success;
  }
}
