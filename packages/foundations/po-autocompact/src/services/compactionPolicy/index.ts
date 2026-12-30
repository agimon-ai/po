import { DEFAULT_COMPACTION_POLICY as DEFAULT_COMPACTION_SETTINGS } from '@agimon-ai/po-core/headless';
import { sessionEntryToContextMessages } from '@agimon-ai/po-session/legacyContext';
import type { FileOperations, SessionEntry } from '@earendil-works/pi-coding-agent';

import {
  CHECKPOINT_HEADINGS,
  CHECKPOINT_MESSAGE_TYPE,
  COMPACTION_THRESHOLDS,
  CONTEXT_MESSAGE_TYPE,
  STATE_VERSION,
} from '../../constants/autocompact';
import type {
  AutocompactContextDetails,
  AutocompactFileDetails,
  AutocompactRatioOverrides,
  AutocompactTokenOverrides,
  AutocompactMessage,
  AutocompactPass,
  AutocompactState,
  CheckpointDecision,
  CheckpointRequestDetails,
  ContextProjection,
} from '../../types/autocompact';

/** V4 projections have numeric timestamps and store custom messages as message entries. */
export type NativePolicyEntry = { id: string; timestamp: number } & (
  | { type: 'message'; message: AutocompactMessage }
  | { type: 'custom'; customType: string; data?: unknown }
  | { type: 'compaction'; summary: string; tokensBefore: number; retainedTail: AutocompactMessage[] }
  | { type: 'branch_summary'; summary: string; fromId?: string | null }
);
export type CompactionPolicyEntry = SessionEntry | NativePolicyEntry;

export function customMessage(
  entry: CompactionPolicyEntry,
): Extract<SessionEntry, { type: 'custom_message' }> | Extract<AutocompactMessage, { role: 'custom' }> | undefined {
  if (entry.type === 'custom_message') return entry;
  if (entry.type === 'message' && entry.message.role === 'custom') return entry.message;
  return undefined;
}

/** Native entries are already projected messages, not Pi journal entries. */
export function policyEntryMessages(entry: CompactionPolicyEntry): AutocompactMessage[] {
  if (typeof entry.timestamp === 'string') return sessionEntryToContextMessages(entry as SessionEntry);
  if (entry.type === 'message') return [entry.message];
  if (entry.type === 'compaction' && 'retainedTail' in entry) {
    return [
      {
        role: 'compactionSummary',
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        timestamp: entry.timestamp,
      },
      ...entry.retainedTail,
    ];
  }
  if (entry.type === 'branch_summary') {
    return [{ role: 'branchSummary', summary: entry.summary, fromId: entry.fromId ?? '', timestamp: entry.timestamp }];
  }
  return [];
}

const SHOULD_COMPACT_PATTERN = /^\s*<shouldCompact>\s*(true|false)\s*<\/shouldCompact>/;
const FILE_SECTION_PATTERN = /\n*<(?:read-files|modified-files)>[\s\S]*?<\/(?:read-files|modified-files)>/g;
// ponytail: the most recently touched paths per list; older ones fall out of state and summaries.
// Raise it, or move file history to the artifact mirror, if long sessions need the full list.
const MAX_FILE_DETAILS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isPass(value: unknown): value is AutocompactPass {
  return value === 1 || value === 2 || value === 3;
}

function assistantText(entry: CompactionPolicyEntry): string | undefined {
  if (entry.type !== 'message' || entry.message.role !== 'assistant') return undefined;
  const text = entry.message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text || undefined;
}

function isAutocompactMessage(value: unknown): value is AutocompactMessage {
  return isRecord(value) && typeof value.role === 'string';
}

export function contextDetailsFromUnknown(value: unknown): AutocompactContextDetails | undefined {
  if (!isRecord(value) || !isStringArray(value.readFiles) || !isStringArray(value.modifiedFiles)) return undefined;
  if (!Array.isArray(value.retainedMessages) || !value.retainedMessages.every(isAutocompactMessage)) return undefined;
  if (!isRecord(value.poAutocompact)) return undefined;
  const marker = value.poAutocompact;
  if (
    marker.version !== STATE_VERSION ||
    (marker.pass !== 2 && marker.pass !== 3) ||
    typeof marker.cycle !== 'number' ||
    typeof marker.requestId !== 'string' ||
    typeof marker.snapshotLeafId !== 'string' ||
    typeof marker.tokensBefore !== 'number'
  )
    return undefined;
  return {
    readFiles: [...value.readFiles],
    modifiedFiles: [...value.modifiedFiles],
    retainedMessages: [...value.retainedMessages],
    poAutocompact: {
      version: STATE_VERSION,
      cycle: marker.cycle,
      pass: marker.pass,
      requestId: marker.requestId,
      snapshotLeafId: marker.snapshotLeafId,
      tokensBefore: marker.tokensBefore,
    },
  };
}

export function createInitialState(): AutocompactState {
  return {
    version: STATE_VERSION,
    cycle: 1,
    pass: 1,
    phase: 'waiting',
    checkpointQueue: [],
    exhaustedPasses: [],
    invalidAttempts: 0,
    baselineTokens: 0,
    baselinePending: false,
    readFiles: [],
    modifiedFiles: [],
  };
}

/**
 * The ratios each pass fires at, with configured values folded in.
 *
 * The ladder only works if it climbs, so a configured pass never sits below the
 * one before it: a file that says pass 2 fires earlier than pass 1 gets pass 1's
 * ratio for pass 2 rather than a pass that can never contribute.
 */
export function compactionRatios(configured: AutocompactRatioOverrides = {}): Record<AutocompactPass, number> {
  let previous = 0;
  const ratios = {} as Record<AutocompactPass, number>;
  for (const pass of [1, 2, 3] as const) {
    const ratio = Math.max(configured[pass] ?? COMPACTION_THRESHOLDS[pass].ratio, previous);
    ratios[pass] = ratio;
    previous = ratio;
  }
  return ratios;
}

export function thresholdTokens(
  pass: AutocompactPass,
  contextWindow: number,
  baselineTokens = 0,
  configured: AutocompactRatioOverrides = {},
  planning = false,
): number {
  const threshold = COMPACTION_THRESHOLDS[pass];
  const ratio = planning ? ({ 1: 0.5, 2: 0.75, 3: 0.9 } as const)[pass] : compactionRatios(configured)[pass];
  const baseline = Math.max(0, Math.min(baselineTokens, contextWindow));
  const remaining = contextWindow - baseline;
  const staged = baseline + Math.min(Math.floor(remaining * ratio), planning ? remaining : threshold.capTokens);
  // Pi compacts natively above `contextWindow - reserveTokens`. A staged threshold above that
  // point can never fire, so the ladder would silently degrade into native compaction: on a
  // 200k window the raw pass 3 ratio lands at 190_000, while Pi already compacted at 183_616.
  const nativeTrigger = contextWindow - DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  return nativeTrigger > baseline ? Math.min(staged, nativeTrigger) : staged;
}

/**
 * Where every pass fires, with a matching model's absolute token checkpoints folded in.
 *
 * A configured token count replaces the ratio only when it fires earlier, so an
 * override can bring a checkpoint forward on a very large window without ever
 * pushing one past the point Pi compacts natively.
 *
 * Two rules keep the ladder usable. A token count at or below the baseline is
 * ignored, because a compaction that lands above it would otherwise satisfy that
 * pass the moment the next cycle opens and re-fire it every turn. And a pass never
 * sits below the one before it, for the same reason {@link compactionRatios}
 * climbs: `evaluateUsage` skips any pass below the one already reached, so a later
 * pass that fires first does not merely reorder the ladder, it locks the earlier
 * passes out of the cycle and forces compaction with no summary ever written.
 */
export function effectiveThresholds(
  contextWindow: number,
  baselineTokens = 0,
  configured: AutocompactRatioOverrides = {},
  tokenOverrides: AutocompactTokenOverrides = {},
  planning = false,
): Record<AutocompactPass, number> {
  let previous = 0;
  const thresholds = {} as Record<AutocompactPass, number>;
  for (const pass of [1, 2, 3] as const) {
    const ratioTokens = thresholdTokens(pass, contextWindow, baselineTokens, configured, planning);
    const absolute = planning ? undefined : tokenOverrides[pass];
    const staged = absolute !== undefined && absolute > baselineTokens ? Math.min(ratioTokens, absolute) : ratioTokens;
    thresholds[pass] = Math.max(staged, previous);
    previous = thresholds[pass];
  }
  return thresholds;
}
export function latestCheckpointArtifactEntry(
  branchEntries: readonly CompactionPolicyEntry[],
): CompactionPolicyEntry | undefined {
  return branchEntries.findLast(
    (entry) =>
      entry.type === 'compaction' ||
      // Staged checkpoints are plain entries so they stay out of the agent's LLM context.
      (entry.type === 'custom' && entry.customType === CHECKPOINT_MESSAGE_TYPE) ||
      // Legacy sessions staged checkpoints as custom messages; committed markers still are.
      customMessage(entry)?.customType === CHECKPOINT_MESSAGE_TYPE ||
      customMessage(entry)?.customType === CONTEXT_MESSAGE_TYPE,
  );
}

export function baselineUsageIsSettled(branchEntries: readonly CompactionPolicyEntry[]): boolean {
  const boundaryIndex = branchEntries.findLastIndex(
    (entry) => entry.type === 'compaction' || customMessage(entry)?.customType === CONTEXT_MESSAGE_TYPE,
  );
  return branchEntries.slice(boundaryIndex + 1).some((entry) => {
    if (entry.type !== 'message' || entry.message.role !== 'assistant') return false;
    const { stopReason, usage } = entry.message;
    if (stopReason === 'aborted' || stopReason === 'error' || !usage) return false;
    return (usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite) > 0;
  });
}

export function retainedMessagesAfterSnapshot(
  branchEntries: readonly CompactionPolicyEntry[],
  snapshotLeafId: string,
): AutocompactMessage[] {
  const snapshotIndex = branchEntries.findIndex((entry) => entry.id === snapshotLeafId);
  if (snapshotIndex === -1) return [];
  return branchEntries
    .slice(snapshotIndex + 1)
    .filter((entry) => customMessage(entry)?.customType !== CHECKPOINT_MESSAGE_TYPE)
    .flatMap(policyEntryMessages);
}

export function projectContextMessages(
  messages: AutocompactMessage[],
  branchEntries: readonly CompactionPolicyEntry[],
): ContextProjection {
  const nativeCompactionIndex = branchEntries.findLastIndex((entry) => entry.type === 'compaction');
  const markerEntry = branchEntries
    .slice(nativeCompactionIndex + 1)
    .findLast((entry) => customMessage(entry)?.customType === CONTEXT_MESSAGE_TYPE);
  const markerMessage = markerEntry && customMessage(markerEntry);
  if (!markerEntry || !markerMessage) {
    return { messages, retainedMessageCount: 0 };
  }

  const details = contextDetailsFromUnknown(markerMessage.details);
  const summary = checkpointSummaryFromEntry(markerEntry);
  if (!details || !summary) return { messages, invalidMarker: true, retainedMessageCount: 0 };

  const markerMessageIndex = messages.findLastIndex(
    (message) =>
      message.role === 'custom' &&
      message.customType === CONTEXT_MESSAGE_TYPE &&
      contextDetailsFromUnknown(message.details)?.poAutocompact.requestId === details.poAutocompact.requestId,
  );
  if (markerMessageIndex === -1) {
    // Native resets already expose the summary and retained tail. Never replay the tail over earlier hook edits.
    const head = messages[0];
    if (
      head?.role === 'compactionSummary' &&
      head.timestamp === markerMessage.timestamp &&
      head.summary === summary &&
      head.tokensBefore === details.poAutocompact.tokensBefore
    ) {
      return { messages, marker: details.poAutocompact, retainedMessageCount: details.retainedMessages.length };
    }
    return { messages, invalidMarker: true, retainedMessageCount: 0 };
  }

  const summaryMessage: AutocompactMessage = {
    role: 'compactionSummary',
    summary,
    tokensBefore: details.poAutocompact.tokensBefore,
    timestamp: messages[markerMessageIndex]?.timestamp ?? Date.now(),
  };
  return {
    messages: [summaryMessage, ...details.retainedMessages, ...messages.slice(markerMessageIndex + 1)],
    marker: details.poAutocompact,
    retainedMessageCount: details.retainedMessages.length,
  };
}

function collectExecFiles(files: FileOperations, details: unknown): void {
  if (!isRecord(details)) return;
  const summary = details.fileOperations;
  // Successful members survive a later script failure, even beyond the recorded call limit.
  if (
    isRecord(summary) &&
    isStringArray(summary.read) &&
    isStringArray(summary.written) &&
    isStringArray(summary.edited)
  ) {
    const add = (target: Set<string>, paths: string[]) => {
      for (const path of paths.slice(-MAX_FILE_DETAILS)) if (path.trim()) target.add(path);
    };
    add(files.read, summary.read);
    add(files.written, summary.written);
    add(files.edited, summary.edited);
    return;
  }
  if (!Array.isArray(details.calls)) return;
  for (const call of details.calls) {
    if (!isRecord(call) || call.ok !== true || !isRecord(call.args)) continue;
    const path = call.args.path;
    if (typeof path !== 'string' || !path.trim()) continue;
    if (call.name === 'files.read') files.read.add(path);
    else if (call.name === 'files.write') files.written.add(path);
    else if (call.name === 'files.edit') files.edited.add(path);
  }
}

export function fileOperationsFromMessages(messages: AutocompactMessage[]): FileOperations {
  const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
  const failed = new Set(
    messages.flatMap((message) => (message.role === 'toolResult' && message.isError ? [message.toolCallId] : [])),
  );
  for (const message of messages) {
    if (message.role === 'toolResult' && message.toolName === 'exec') collectExecFiles(fileOps, message.details);
    if (message.role === 'custom' && message.customType === 'po-codemode-finished') {
      const result = isRecord(message.details) ? message.details.result : undefined;
      if (isRecord(result)) collectExecFiles(fileOps, result.details);
    }
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type !== 'toolCall' || failed.has(block.id)) continue;
      const path = typeof block.arguments.path === 'string' ? block.arguments.path : undefined;
      if (!path) continue;
      if (block.name === 'read') fileOps.read.add(path);
      else if (block.name === 'write') fileOps.written.add(path);
      else if (block.name === 'edit') fileOps.edited.add(path);
    }
  }
  return fileOps;
}

export function parseState(value: unknown): AutocompactState | undefined {
  if (!isRecord(value)) return undefined;
  if (value.version !== STATE_VERSION || typeof value.cycle !== 'number' || !isPass(value.pass)) return undefined;
  if (
    value.phase !== 'waiting' &&
    value.phase !== 'checkpoint_pending' &&
    value.phase !== 'checkpoint_ready' &&
    value.phase !== 'compacting'
  )
    return undefined;
  const baselineTokens = value.baselineTokens ?? 0;
  if (typeof baselineTokens !== 'number' || baselineTokens < 0) return undefined;
  const baselinePending = value.baselinePending ?? false;
  if (typeof baselinePending !== 'boolean') return undefined;
  const checkpointQueue = value.checkpointQueue ?? [];
  if (
    !Array.isArray(checkpointQueue) ||
    !checkpointQueue.every(isPass) ||
    checkpointQueue.some((pass, index) => index > 0 && pass <= checkpointQueue[index - 1]!)
  )
    return undefined;
  // Sessions persisted before bounded retry landed simply have no attempt history to restore.
  const exhaustedPasses = value.exhaustedPasses ?? [];
  if (!Array.isArray(exhaustedPasses) || !exhaustedPasses.every(isPass)) return undefined;
  const invalidAttempts = value.invalidAttempts ?? 0;
  if (typeof invalidAttempts !== 'number' || invalidAttempts < 0) return undefined;
  if (!isStringArray(value.readFiles) || !isStringArray(value.modifiedFiles)) return undefined;
  // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
  if (value.reason !== undefined && value.reason !== 'bot_idle') return undefined;
  if (value.requestId !== undefined && typeof value.requestId !== 'string') return undefined;
  if (value.compactionPass !== undefined && value.compactionPass !== 2 && value.compactionPass !== 3) return undefined;
  if ('latestCheckpointEntryId' in value) return undefined;
  if (value.latestCheckpointSnapshotLeafId !== undefined && typeof value.latestCheckpointSnapshotLeafId !== 'string')
    return undefined;
  if (value.lastAttemptLeafId !== undefined && typeof value.lastAttemptLeafId !== 'string') return undefined;
  if (value.snapshotLeafId !== undefined && typeof value.snapshotLeafId !== 'string') return undefined;
  if (value.snapshotTokens !== undefined && (typeof value.snapshotTokens !== 'number' || value.snapshotTokens < 0))
    return undefined;
  if (value.pendingCheckpoint !== undefined && typeof value.pendingCheckpoint !== 'string') return undefined;

  return {
    version: STATE_VERSION,
    cycle: value.cycle,
    pass: value.pass,
    phase: value.phase,
    ...(value.reason ? { reason: value.reason } : {}),
    checkpointQueue: [...checkpointQueue],
    ...(value.queuePlanning === true ? { queuePlanning: true } : {}),
    ...(typeof value.queueWindow === 'number' && Number.isSafeInteger(value.queueWindow)
      ? { queueWindow: value.queueWindow }
      : {}),
    exhaustedPasses: [...exhaustedPasses],
    invalidAttempts,
    baselineTokens,
    baselinePending,
    readFiles: [...value.readFiles],
    modifiedFiles: [...value.modifiedFiles],
    ...(value.requestId ? { requestId: value.requestId } : {}),
    ...(value.compactionPass ? { compactionPass: value.compactionPass } : {}),
    ...(value.latestCheckpointSnapshotLeafId
      ? { latestCheckpointSnapshotLeafId: value.latestCheckpointSnapshotLeafId }
      : {}),
    ...(value.lastAttemptLeafId ? { lastAttemptLeafId: value.lastAttemptLeafId } : {}),
    ...(value.snapshotLeafId ? { snapshotLeafId: value.snapshotLeafId } : {}),
    ...(value.snapshotTokens !== undefined ? { snapshotTokens: value.snapshotTokens } : {}),
    ...(value.pendingCheckpoint ? { pendingCheckpoint: value.pendingCheckpoint } : {}),
  };
}

const TAGGED_HISTORY_BLOCK = /\n*<recoverable-tagged-history>[\s\S]*?<\/recoverable-tagged-history>\n*/gu;

/** Remove appended `<recoverable-tagged-history>` blocks so they never feed back into a later summary. */
export function stripTaggedHistoryBlock(text: string): string {
  return text.replace(TAGGED_HISTORY_BLOCK, '\n').trim();
}

export function checkpointSummaryFromEntry(entry: CompactionPolicyEntry | undefined): string | undefined {
  const summary = checkpointSummaryText(entry);
  return summary === undefined ? undefined : stripTaggedHistoryBlock(summary) || undefined;
}

function checkpointSummaryText(entry: CompactionPolicyEntry | undefined): string | undefined {
  if (!entry) return undefined;
  if (entry.type === 'compaction') return entry.summary.trim() || undefined;
  if (entry.type === 'custom') {
    return isRecord(entry.data) && typeof entry.data.summary === 'string'
      ? entry.data.summary.trim() || undefined
      : undefined;
  }
  const marker = customMessage(entry);
  if (marker) {
    const content =
      typeof marker.content === 'string'
        ? marker.content
        : marker.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('\n');
    return content.trim() || undefined;
  }
  return assistantText(entry);
}

export function parseCheckpointDecision(response: string): CheckpointDecision {
  const match = response.match(SHOULD_COMPACT_PATTERN);
  const summary = response.replace(SHOULD_COMPACT_PATTERN, '').trim();
  if (!match || /<\s*\/?\s*shouldCompact/i.test(summary)) return { summary };
  return { summary, shouldCompact: match[1] === 'true' };
}

export function isStructuredCheckpoint(summary: string): boolean {
  return CHECKPOINT_HEADINGS.every((heading) => summary.includes(heading));
}

export function createRequestId(
  sessionId: string,
  cycle: number,
  pass: AutocompactPass,
  leafId: string | null,
): string {
  return `${sessionId}:${cycle}:${pass}:${leafId ?? 'root'}`;
}

export function checkpointRequestDetails(
  cycle: number,
  pass: AutocompactPass,
  requestId: string,
): CheckpointRequestDetails {
  return { version: STATE_VERSION, cycle, pass, requestId };
}

export function mergeFileDetails(
  current: AutocompactFileDetails,
  fileOps?: FileOperations,
  additional?: AutocompactFileDetails,
): AutocompactFileDetails {
  const modified = new Set([
    ...current.modifiedFiles,
    ...(additional?.modifiedFiles ?? []),
    ...(fileOps ? [...fileOps.edited, ...fileOps.written] : []),
  ]);
  const read = new Set([...current.readFiles, ...(additional?.readFiles ?? []), ...(fileOps ? [...fileOps.read] : [])]);
  for (const path of modified) read.delete(path);
  // Sets keep insertion order, so the tail holds the newest paths.
  const recent = (paths: Set<string>) => [...paths].slice(-MAX_FILE_DETAILS).sort();
  return { readFiles: recent(read), modifiedFiles: recent(modified) };
}

export function fileDetailsFromUnknown(value: unknown): AutocompactFileDetails | undefined {
  if (!isRecord(value) || !isStringArray(value.readFiles) || !isStringArray(value.modifiedFiles)) return undefined;
  return { readFiles: value.readFiles, modifiedFiles: value.modifiedFiles };
}

export function withCanonicalFileSections(summary: string, details: AutocompactFileDetails): string {
  const sections: string[] = [];
  if (details.readFiles.length > 0) sections.push(`<read-files>\n${details.readFiles.join('\n')}\n</read-files>`);
  if (details.modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${details.modifiedFiles.join('\n')}\n</modified-files>`);
  }
  const normalized = summary.replace(FILE_SECTION_PATTERN, '').trim();
  return sections.length > 0 ? `${normalized}\n\n${sections.join('\n\n')}` : normalized;
}
