import type { DelegationManager } from '../delegation';
import type { TaskStore } from '../taskStore';

export interface TaskNamespaceOptions {
  store: TaskStore;
  manager: DelegationManager | undefined;
  maxTasks: number;
  /** Person zone for routine day keys; UTC when it returns nothing. */
  timeZone?: () => string | undefined;
  /** Ready applied profile key (`${profileName}:${playbookHash}`) for reviewToken and reconciliation. */
  profileKey?: () => string | undefined;
  sessionId: string;
  readonly signal?: AbortSignal;
  assertAvailable(): void;
}
