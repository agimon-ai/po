import type { ImageContent } from '@earendil-works/pi-ai';

export interface DirectHarnessQueuedInput {
  displayedRevisions?: Record<string, number>;
  settingsMismatch?: boolean;
  id: string;
  text: string;
  images?: ImageContent[];
  delivery: 'steer' | 'followUp' | 'nextRun';
  scheduling: 'automatic' | 'held';
  disposition: 'pending' | 'handoff';
}

export interface DirectHarnessLifecycle {
  revision: number;
  settlementHook?: string;
  operation: { id: string; kind: 'run' | 'compaction' | 'navigation'; status: 'open' | 'aborting' } | null;
  paused: boolean;
  holdReason?: 'switch_failed' | 'switch_pending' | 'stopped' | 'paused';
  heldMessageCount?: number;
  queue: DirectHarnessQueuedInput[];
  /** Steers in pi.inbox not yet placed, keyed by submission id; omitted when none wait. */
  steers?: DirectHarnessPendingSteer[];
}

export interface DirectHarnessPendingSteer extends Pick<DirectHarnessQueuedInput, 'id' | 'text' | 'images'> {
  sender?: { kind: 'human'; id?: string; name: string };
}
