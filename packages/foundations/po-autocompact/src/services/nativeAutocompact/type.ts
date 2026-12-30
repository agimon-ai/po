import type { PoHeadlessExecutionContext, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { AdmittedModes } from '../admittedModes/type';
import type { AutocompactAccess, CompactActiveToolRequest } from '../autocompactNamespace/type';
import type { AutocompactTelemetry } from '../autocompactTelemetry';
import type { CompactResult, DurableContextEdit } from './curation';

/**
 * Pending Step 2 (`po-core`) `PoHeadlessSession` surface aligned directly with
 * Petra #16's `ActiveToolCompactionRequest` (`callId`, `summaryAttempt`, `instructions`).
 * `readEntriesById` is already on `PoHeadlessSession` (`PoHeadlessHistoryReads`) and is not shadowed here.
 */
export interface ActiveToolSessionBridge {
  compactActiveTool?(input: {
    callId: string;
    summaryAttempt: string;
    instructions?: string;
    signal: AbortSignal;
    summarize: (boundary: {
      readonly firstKept: string;
      readonly windowEntries: readonly unknown[];
      readonly branchEdits?: ReadonlyMap<string, DurableContextEdit> | readonly unknown[];
    }) => Promise<{ readonly summary: string; readonly summarized: number; readonly model: string }>;
  }): Promise<CompactResult>;
  readBranchEdits?(): Promise<ReadonlyMap<string, DurableContextEdit> | readonly unknown[]>;
}
export interface NativeAutocompactDependencies {
  fs?: FileSystem;
  /** Read the applied mode from the live session, not a captured hook selection. */
  planSelected?: () => boolean;
  telemetry: AutocompactTelemetry;
  /** The host-admitted settings; standalone callers without a reader use defaults. */
  modes?: AdmittedModes | undefined;
  /** Optional jitter upper bound (ms) added to bot idle timers to spread concurrent sessions. */
  idleJitterMs?: number;
  /** Optional RNG in [0, 1) for idle timer jitter; defaults to Math.random. */
  random?: () => number;
  /** Optional host-wide concurrency gate held through background checkpoint summary completion. */
  acquireSummarySlot?: (signal: AbortSignal) => Promise<() => void>;
}

export interface NativeAutocompactRuntime extends AutocompactAccess {
  compactActiveTool(request: CompactActiveToolRequest): Promise<CompactResult>;
  /** Optional request-tail context-fill reminder; never consumes a milestone on speculative reads. */
  contextFillReminder(execution: PoHeadlessExecutionContext): Promise<string>;
  /** Follows the UI hub and context contributions; the returned stop detaches both. */
  attach(this: void, scope: Pick<PoServerScopeService, 'follow'>): () => void;
  hooks: readonly PoHeadlessHook[];
  start(context: PoHeadlessExecutionContext): Promise<void>;
  stop(this: void): Promise<void>;
}
