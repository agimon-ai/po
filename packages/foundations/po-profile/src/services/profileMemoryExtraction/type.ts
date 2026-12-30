import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';

import type { ProfileMemoryStore } from '../profileMemoryStore/type';
import type { ProfileRuntime } from '../profileRuntime/type';

export interface ProfileMemoryExtractionOptions {
  readonly store: ProfileMemoryStore;
  readonly runtime: Pick<ProfileRuntime, 'readSelection'>;
  /** Read at every settle so a config reload takes effect without a restart. */
  readonly automatic: () => boolean;
  readonly now?: () => number;
  readonly onError: (error: unknown, execution: PoHeadlessExecutionContext) => void;
}

export interface ProfileMemoryExtraction {
  /** Schedules at most one background extraction and returns at once; never awaits the model. */
  settle(execution: PoHeadlessExecutionContext): void;
  /** Aborts the in-flight model call, if any. */
  dispose(): void;
}
