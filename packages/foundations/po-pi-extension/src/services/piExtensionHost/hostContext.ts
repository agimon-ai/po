import type { AgentMessage, HookMap } from '@agimon-ai/po-core/piExtensionSupport';

import { hasNewPiMarker, readPiWindow } from './bridgedSessionManager';
import { toPiCompactionPreparation, toHarnessCompactResult, piBranchEntries } from './hostHelpers';
import { type PiExtensionHostState } from './hostState';

export function createHostContext(host: PiExtensionHostState) {
  const { runtime, resetBackfill } = host;

  const transformContext = async (messages: AgentMessage[], emit = true): Promise<AgentMessage[]> => {
    if (host.runner === undefined) return messages;
    // Journal publication can trail admission and publishes only position zero of each raw record.
    const lane = runtime.conversationId;
    const startedNonEmpty = host.sessionManager !== undefined && host.sessionManager.getLeafId() !== null;
    if (
      !startedNonEmpty ||
      host.backfill?.lane !== lane ||
      (host.backfill.openingLeaf !== undefined && host.sessionSync?.pending().length)
    )
      resetBackfill();
    const previous = host.backfill;
    const epoch = host.backfillEpoch;
    let beforeSweep =
      previous === undefined ? new Set(host.sessionManager?.getEntries().map((entry) => entry.id)) : undefined;
    let pendingAtSweep = previous === undefined ? (host.sessionSync?.pending() ?? []) : [];
    let swept = previous === undefined;
    let raw = previous === undefined ? await readPiWindow(runtime) : await runtime.readEntriesFrom(previous.seq);
    const compaction = raw.entries.findLast((entry) => entry.type === 'compaction');
    // A legacy retained tail can reach before the last in-memory cut. Prove it from durable
    // suffixes once per new compaction, rather than counting only the already-truncated mirror.
    if (
      previous !== undefined &&
      (raw.entries[0]?.seq !== previous.seq ||
        (compaction !== undefined && compaction.id !== host.windowedCompaction) ||
        (previous.openingLeaf !== undefined &&
          (!raw.entries.some((entry) => entry.seq === previous.seq && entry.id === previous.openingLeaf) ||
            (await hasNewPiMarker(runtime, previous.seq, raw.entries)))))
    ) {
      beforeSweep = new Set(host.sessionManager?.getEntries().map((entry) => entry.id));
      pendingAtSweep = host.sessionSync?.pending() ?? [];
      raw = await readPiWindow(runtime);
      swept = true;
    }
    const { entries, leafId } = raw;
    // Replay every position, including the boundary record; append is idempotent and retains mirror aliases.
    if (epoch === host.backfillEpoch && runtime.conversationId === lane) {
      if (swept && entries.length > 0)
        host.sessionSync?.replace(entries, [
          ...pendingAtSweep,
          ...(host.sessionManager?.getEntries().filter((entry) => !beforeSweep?.has(entry.id)) ?? []),
        ]);
      else {
        for (const entry of entries) host.sessionSync?.append(entry);
        const leaf = host.sessionSync?.toPiId(leafId) ?? leafId;
        if (leaf !== null && host.sessionManager?.getEntry(leaf) !== undefined) host.sessionManager?.branch(leaf);
        if (entries.some((entry) => entry.type === 'compaction')) host.sessionSync?.compact();
      }
      if (swept) host.windowedCompaction = entries.findLast((entry) => entry.type === 'compaction')?.id;
    }
    const leaf =
      host.sessionSync?.localLeaf(host.sessionManager?.getLeafId() ?? null) ??
      (swept ? host.sessionManager?.getLeafId() : undefined) ??
      host.sessionSync?.toPiId(leafId) ??
      leafId;
    if (
      epoch === host.backfillEpoch &&
      runtime.conversationId === lane &&
      host.sessionManager &&
      leaf !== null &&
      host.sessionManager.getEntry(leaf) !== undefined
    )
      host.sessionManager.branch(leaf);
    const seq = entries.at(-1)?.seq;
    const transformed =
      emit && (host.runner.hasHandlers('context') || host.runner.hasHandlers('context_with_system'))
        ? await host.runner.emitContext(messages)
        : messages;
    // Empty starting branches need another full sweep to retry previously unconvertible compactions.
    // Neither a failure nor a read completed after navigation may publish a watermark.
    if (
      startedNonEmpty &&
      epoch === host.backfillEpoch &&
      runtime.conversationId === lane &&
      host.backfill === previous
    )
      host.backfill = seq === undefined ? undefined : { lane, seq };
    return transformed;
  };

  const beforeCompaction = async (
    event: HookMap['before_compaction']['event'],
  ): Promise<HookMap['before_compaction']['result']> => {
    if (host.runner === undefined || !host.runner.hasHandlers('session_before_compact')) return undefined;
    const branchEntries = piBranchEntries((await readPiWindow(runtime)).entries);
    const result = await host.runner.emit({
      type: 'session_before_compact',
      preparation: toPiCompactionPreparation(event.preparation),
      branchEntries,
      ...(event.customInstructions === undefined ? {} : { customInstructions: event.customInstructions }),
      reason: event.reason,
      willRetry: event.reason === 'overflow',
      // The harness exposes no per-compaction signal. A handler that checks this sees an
      // accurate "not aborted" at the moment it runs; only a long handler misses a later abort.
      signal: new AbortController().signal,
    });
    if (result?.cancel === true) return { decline: true };
    if (result?.compaction === undefined) return undefined;
    host.compactionFromExtension = true;
    return { compaction: toHarnessCompactResult(result.compaction, branchEntries) };
  };

  return { transformContext, beforeCompaction };
}
