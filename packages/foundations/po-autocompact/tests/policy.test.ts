import { DEFAULT_COMPACTION_POLICY } from '@agimon-ai/po-core/headless';
import { sessionEntryToContextMessages } from '@agimon-ai/po-session/legacyContext';
import {
  buildSessionContext,
  DEFAULT_COMPACTION_SETTINGS,
  sessionEntryToContextMessages as piEntryMessages,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import { CHECKPOINT_MESSAGE_TYPE, CONTEXT_MESSAGE_TYPE } from '../src/constants/autocompact';
import {
  type NativePolicyEntry,
  policyEntryMessages,
  baselineUsageIsSettled,
  checkpointSummaryFromEntry,
  compactionRatios,
  effectiveThresholds,
  contextDetailsFromUnknown,
  createInitialState,
  fileDetailsFromUnknown,
  fileOperationsFromMessages,
  isStructuredCheckpoint,
  latestCheckpointArtifactEntry,
  mergeFileDetails,
  parseCheckpointDecision,
  parseState,
  projectContextMessages,
  retainedMessagesAfterSnapshot,
  thresholdTokens,
  withCanonicalFileSections,
} from '../src/services/compactionPolicy';

describe('portable policy primitives', () => {
  it('preserves the Pi reserve-token boundary', () => {
    expect(DEFAULT_COMPACTION_POLICY.reserveTokens).toBe(DEFAULT_COMPACTION_SETTINGS.reserveTokens);
  });

  it('preserves the legacy journal message projection', () => {
    const entry = assistantEntry('checkpoint');
    expect(sessionEntryToContextMessages(entry)).toEqual(piEntryMessages(entry));
  });
});
const STRUCTURED_CHECKPOINT = `## Goal
Ship staged compaction.
## Constraints & Preferences
Keep manual compaction.
## Progress
### Done
Policy designed.
### In Progress
Implementation.
### Blocked
None.
## Key Decisions
Use iterative checkpoints.
## Next Steps
Run tests.
## Critical Context
src/extension.ts`;

function assistantEntry(text: string, stopReason: 'stop' | 'aborted' = 'stop'): SessionEntry {
  return {
    type: 'message',
    id: 'assistant',
    parentId: 'request',
    timestamp: '2026-08-03T00:00:00.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: 1,
    },
  };
}

describe('autocompact policy', () => {
  it('uses exact percentages for a 128k context window', () => {
    expect(thresholdTokens(1, 128_000)).toBe(64_000);
    expect(thresholdTokens(2, 128_000)).toBe(96_000);
    // The raw 95% ratio lands at 121_600, above the 111_616 point where Pi compacts natively.
    expect(thresholdTokens(3, 128_000)).toBe(111_616);
  });

  it('uses uncapped main planning thresholds above the baseline, subject to native reserve', () => {
    const planning = (window: number, baseline = 0) =>
      effectiveThresholds(window, baseline, { 1: 0.1 }, { 1: 75000, 2: 125000, 3: 175000 }, true);
    expect(planning(200_000)).toEqual({ 1: 100_000, 2: 150_000, 3: 180_000 });
    expect(planning(512_000)).toEqual({ 1: 256_000, 2: 384_000, 3: 460_800 });
    expect(planning(1_000_000, 100_000)).toEqual({ 1: 550_000, 2: 775_000, 3: 910_000 });
    expect(planning(32_000)).toEqual({ 1: 15616, 2: 15616, 3: 15616 });
  });

  it('caps thresholds for a one-million-token context window', () => {
    expect(thresholdTokens(1, 1_000_000)).toBe(200_000);
    expect(thresholdTokens(2, 1_000_000)).toBe(500_000);
    expect(thresholdTokens(3, 1_000_000)).toBe(800_000);
  });

  it('measures thresholds from the latest compaction baseline', () => {
    expect(thresholdTokens(1, 200_000, 30_000)).toBe(115_000);
    expect(thresholdTokens(2, 200_000, 30_000)).toBe(157_500);
    expect(thresholdTokens(3, 200_000, 30_000)).toBe(183_616);
    expect(thresholdTokens(1, 200_000, 250_000)).toBe(200_000);
  });

  it('keeps every staged threshold below the point where Pi compacts natively', () => {
    // Pi compacts once usage passes contextWindow - 16_384, so an unclamped ladder would let
    // native compaction win before the staged passes ever fired.
    expect(thresholdTokens(3, 200_000)).toBe(183_616);
    expect(thresholdTokens(3, 32_000)).toBe(15_616);
    expect(thresholdTokens(1, 32_000)).toBe(15_616);
  });

  it('takes configured pass ratios and keeps the ladder climbing', () => {
    expect(compactionRatios()).toEqual({ 1: 0.5, 2: 0.75, 3: 0.95 });
    expect(compactionRatios({ 1: 0.4 })).toEqual({ 1: 0.4, 2: 0.75, 3: 0.95 });
    // A pass configured below the one before it would never contribute, so it is
    // raised rather than left as a rung that can never fire.
    expect(compactionRatios({ 1: 0.8, 2: 0.6 })).toEqual({ 1: 0.8, 2: 0.8, 3: 0.95 });

    expect(thresholdTokens(1, 1_000_000, 0, { 1: 0.1 })).toBe(100_000);
  });

  it('brings a pass forward when a model pins it to fewer tokens than the ratio', () => {
    // Half of a one-million-token window is 500_000; the whole point of the override.
    expect(effectiveThresholds(1_000_000, 0, {}, { 1: 75_000, 2: 150_000, 3: 200_000 })).toEqual({
      1: 75_000,
      2: 150_000,
      3: 200_000,
    });
  });

  it('ignores a token checkpoint that would fire later than the ratio already does', () => {
    const ratioOnly = effectiveThresholds(200_000);
    expect(ratioOnly).toEqual({ 1: 100_000, 2: 150_000, 3: 183_616 });
    // Lower of the two wins, so a value above the ratio is inert rather than a delay.
    expect(effectiveThresholds(200_000, 0, {}, { 1: 500_000 })).toEqual(ratioOnly);
  });

  it('keeps a token checkpoint below the point where Pi compacts natively', () => {
    // The ratio value is already clamped to 183_616, and the override may only lower it.
    expect(effectiveThresholds(200_000, 0, {}, { 3: 199_999 })[3]).toBe(183_616);
  });

  it('drops a token checkpoint the cycle baseline has already passed', () => {
    // A compaction landing at 90_000 would otherwise satisfy a 75_000 pass immediately and
    // re-fire it every turn, so the pass falls back to its ratio for the rest of the cycle.
    // Pass 2's 150_000 survives the baseline but is then raised to pass 1's rung, because a
    // pass that fires before the one ahead of it locks that one out.
    expect(effectiveThresholds(1_000_000, 90_000, {}, { 1: 75_000, 2: 150_000 })).toEqual({
      1: 290_000,
      2: 290_000,
      3: 890_000,
    });
    // Equal to the baseline is also spent, not a checkpoint that fires at once.
    expect(effectiveThresholds(1_000_000, 75_000, {}, { 1: 75_000 })[1]).toBe(275_000);
  });

  it('keeps the token ladder climbing when a file lists a later pass lower', () => {
    // evaluateUsage skips any pass below the one already reached, so a pass 2 that fired
    // first would lock pass 1 out of the cycle rather than merely reorder the ladder.
    expect(effectiveThresholds(1_000_000, 0, {}, { 1: 200_000, 2: 75_000 })).toEqual({
      1: 200_000,
      2: 200_000,
      3: 800_000,
    });
  });

  it('leaves the ratio ladder untouched when no model override applies', () => {
    expect(effectiveThresholds(128_000)).toEqual({ 1: 64_000, 2: 96_000, 3: 111_616 });
    expect(effectiveThresholds(200_000, 30_000)).toEqual({ 1: 115_000, 2: 157_500, 3: 183_616 });
  });
  it('extracts the agent-owned pass 2 decision from the checkpoint', () => {
    expect(parseCheckpointDecision(`<shouldCompact>true</shouldCompact>\n${STRUCTURED_CHECKPOINT}`)).toEqual({
      shouldCompact: true,
      summary: STRUCTURED_CHECKPOINT,
    });
    expect(parseCheckpointDecision(`<shouldCompact>false</shouldCompact>\n${STRUCTURED_CHECKPOINT}`)).toEqual({
      shouldCompact: false,
      summary: STRUCTURED_CHECKPOINT,
    });
    expect(parseCheckpointDecision(STRUCTURED_CHECKPOINT)).toEqual({ summary: STRUCTURED_CHECKPOINT });
  });

  it('recognizes only complete structured checkpoints', () => {
    expect(isStructuredCheckpoint(STRUCTURED_CHECKPOINT)).toBe(true);
    expect(isStructuredCheckpoint('## Goal\nIncomplete')).toBe(false);
  });

  it('retains parent messages added after the snapshot and excludes staged checkpoints', () => {
    const snapshot = { ...assistantEntry('snapshot'), id: 'snapshot', parentId: null } as SessionEntry;
    const staged: SessionEntry = {
      type: 'custom_message',
      id: 'staged',
      parentId: 'snapshot',
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: CHECKPOINT_MESSAGE_TYPE,
      content: 'internal staged summary',
      display: false,
    };
    const newer = { ...assistantEntry('newer'), id: 'newer', parentId: 'staged' } as SessionEntry;

    expect(JSON.stringify(retainedMessagesAfterSnapshot([snapshot, staged, newer], 'snapshot'))).toContain('newer');
    expect(JSON.stringify(retainedMessagesAfterSnapshot([snapshot, staged, newer], 'snapshot'))).not.toContain(
      'internal staged summary',
    );
    expect(retainedMessagesAfterSnapshot([snapshot], 'missing')).toEqual([]);
  });

  it('finds the newest checkpoint artifact on the branch', () => {
    const staged: SessionEntry = {
      type: 'custom_message',
      id: 'staged',
      parentId: null,
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: CHECKPOINT_MESSAGE_TYPE,
      content: 'staged summary',
      display: false,
    };
    const marker: SessionEntry = { ...staged, id: 'marker', customType: CONTEXT_MESSAGE_TYPE, content: 'committed' };
    const assistant = { ...assistantEntry('newer'), id: 'newer' } as SessionEntry;

    expect(latestCheckpointArtifactEntry([staged, marker, assistant])?.id).toBe('marker');
    expect(latestCheckpointArtifactEntry([marker, staged])?.id).toBe('staged');
    expect(latestCheckpointArtifactEntry([assistant])).toBeUndefined();
  });

  it('chains from a staged checkpoint entry that stays out of the agent context', () => {
    const snapshot = { ...assistantEntry('snapshot'), id: 'snapshot' } as SessionEntry;
    const staged: SessionEntry = {
      type: 'custom',
      id: 'staged',
      parentId: 'snapshot',
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: CHECKPOINT_MESSAGE_TYPE,
      data: { version: 2, cycle: 1, pass: 1, requestId: 'request-1', summary: ' staged summary ' },
    };

    expect(latestCheckpointArtifactEntry([snapshot, staged])?.id).toBe('staged');
    expect(checkpointSummaryFromEntry(staged)).toBe('staged summary');
    expect(JSON.stringify(buildSessionContext([snapshot, staged]).messages)).not.toContain('staged summary');
  });

  it('treats the baseline as settled only after an assistant responds past the newest boundary', () => {
    const assistant = { ...assistantEntry('before'), id: 'before' } as SessionEntry;
    const marker: SessionEntry = {
      type: 'custom_message',
      id: 'marker',
      parentId: null,
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: CONTEXT_MESSAGE_TYPE,
      content: 'committed',
      display: false,
    };
    const settled = { ...assistantEntry('after'), id: 'after' } as SessionEntry;
    const aborted = { ...assistantEntry('aborted', 'aborted'), id: 'aborted' } as SessionEntry;

    expect(baselineUsageIsSettled([assistant, marker])).toBe(false);
    expect(baselineUsageIsSettled([assistant, marker, aborted])).toBe(false);
    expect(baselineUsageIsSettled([assistant, marker, settled])).toBe(true);
    expect(baselineUsageIsSettled([assistant])).toBe(true);
  });

  it('parses valid state and rejects malformed state', () => {
    const state = createInitialState();
    state.requestId = 'request';
    expect(parseState(state)).toEqual(state);
    const legacyState = { ...state } as Record<string, unknown>;
    delete legacyState.baselineTokens;
    delete legacyState.baselinePending;
    delete legacyState.checkpointQueue;
    delete legacyState.exhaustedPasses;
    delete legacyState.invalidAttempts;
    expect(parseState(legacyState)).toMatchObject({
      baselineTokens: 0,
      baselinePending: false,
      checkpointQueue: [],
      exhaustedPasses: [],
      invalidAttempts: 0,
    });
    expect(parseState({ ...state, pass: 4 })).toBeUndefined();
    expect(parseState({ ...state, phase: 'invalid' })).toBeUndefined();
    expect(parseState({ ...state, baselineTokens: -1 })).toBeUndefined();
    expect(parseState({ ...state, baselinePending: 'yes' })).toBeUndefined();
    expect(parseState({ ...state, checkpointQueue: [2, 1] })).toBeUndefined();
    expect(parseState({ ...state, checkpointQueue: [1, 1] })).toBeUndefined();
    expect(parseState({ ...state, checkpointQueue: [4] })).toBeUndefined();
    expect(parseState({ ...state, exhaustedPasses: [4] })).toBeUndefined();
    expect(parseState({ ...state, invalidAttempts: -1 })).toBeUndefined();
    expect(parseState({ ...state, readFiles: [1] })).toBeUndefined();
    expect(parseState({ ...state, requestId: 1 })).toBeUndefined();
    expect(parseState({ ...state, compactionPass: 1 })).toBeUndefined();
    expect(parseState({ ...state, version: 1 })).toBeUndefined();
    expect(parseState({ ...state, latestCheckpointSnapshotLeafId: 1 })).toBeUndefined();
    expect(parseState({ ...state, lastAttemptLeafId: 1 })).toBeUndefined();
    expect(parseState({ ...state, snapshotLeafId: 1 })).toBeUndefined();
    expect(parseState({ ...state, snapshotTokens: -1 })).toBeUndefined();
    expect(parseState({ ...state, pendingCheckpoint: 1 })).toBeUndefined();
    expect(parseState(null)).toBeUndefined();
  });

  it('reads checkpoint summaries from compaction, custom, and assistant entries', () => {
    const compaction: SessionEntry = {
      type: 'compaction',
      id: 'compaction',
      parentId: null,
      timestamp: '2026-08-03T00:00:00.000Z',
      summary: ' Compacted checkpoint ',
      firstKeptEntryId: 'keep',
      tokensBefore: 100,
    };
    const customText: SessionEntry = {
      type: 'custom_message',
      id: 'custom-text',
      parentId: 'compaction',
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: 'checkpoint',
      content: ' Custom checkpoint ',
      display: false,
    };
    const customBlocks: SessionEntry = {
      ...customText,
      id: 'custom-blocks',
      content: [
        { type: 'text', text: 'First' },
        { type: 'text', text: 'Second' },
      ],
    };
    const user: SessionEntry = {
      type: 'message',
      id: 'user',
      parentId: 'custom-blocks',
      timestamp: '2026-08-03T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'User message' }], timestamp: 1 },
    };

    expect(checkpointSummaryFromEntry(compaction)).toBe('Compacted checkpoint');
    expect(checkpointSummaryFromEntry(customText)).toBe('Custom checkpoint');
    expect(checkpointSummaryFromEntry(customBlocks)).toBe('First\nSecond');
    expect(checkpointSummaryFromEntry(assistantEntry(' Assistant checkpoint '))).toBe('Assistant checkpoint');
    expect(checkpointSummaryFromEntry(user)).toBeUndefined();
    expect(checkpointSummaryFromEntry(undefined)).toBeUndefined();
  });

  it('keeps modified files out of read-only details and writes canonical sections', () => {
    const state = createInitialState();
    state.readFiles = ['src/read.ts', 'src/changed.ts'];
    const details = mergeFileDetails(state, {
      read: new Set(['src/new-read.ts']),
      written: new Set(['src/new.ts']),
      edited: new Set(['src/changed.ts']),
    });

    expect(details).toEqual({
      readFiles: ['src/new-read.ts', 'src/read.ts'],
      modifiedFiles: ['src/changed.ts', 'src/new.ts'],
    });
    expect(withCanonicalFileSections('Summary.', details)).toContain(
      '<modified-files>\nsrc/changed.ts\nsrc/new.ts\n</modified-files>',
    );
    expect(fileDetailsFromUnknown(details)).toEqual(details);
    expect(fileDetailsFromUnknown({ readFiles: 'invalid', modifiedFiles: [] })).toBeUndefined();
  });

  it('caps file details at the newest paths so persisted state stays small', () => {
    const state = createInitialState();
    state.readFiles = Array.from({ length: 600 }, (_, index) => `old/${String(index).padStart(3, '0')}.ts`);
    const details = mergeFileDetails(state, { read: new Set(['new/read.ts']), written: new Set(), edited: new Set() });
    expect(details.readFiles).toHaveLength(500);
    expect(details.readFiles).toContain('new/read.ts');
    expect(details.readFiles).not.toContain('old/000.ts');
  });

  it('projects the latest logical checkpoint into model context without changing the branch', () => {
    const archived = { ...assistantEntry('archived'), id: 'archived', parentId: null } as SessionEntry;
    const retained = { ...assistantEntry('retained'), id: 'retained', parentId: 'archived' } as SessionEntry;
    const marker: SessionEntry = {
      type: 'custom_message',
      id: 'marker',
      parentId: 'retained',
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: CONTEXT_MESSAGE_TYPE,
      content: STRUCTURED_CHECKPOINT,
      display: false,
      details: {
        readFiles: [],
        modifiedFiles: [],
        retainedMessages: buildSessionContext([retained]).messages,
        poAutocompact: {
          version: 2,
          cycle: 1,
          pass: 2,
          requestId: 'request-1',
          snapshotLeafId: 'archived',
          tokensBefore: 100_000,
        },
      },
    };
    const newer = { ...assistantEntry('newer'), id: 'newer', parentId: 'marker' } as SessionEntry;
    const branch = [archived, retained, marker, newer];
    const projection = projectContextMessages(buildSessionContext(branch).messages, branch);

    expect(branch.map((entry) => entry.id)).toEqual(['archived', 'retained', 'marker', 'newer']);
    expect(projection.messages.map((message) => message.role)).toEqual(['compactionSummary', 'assistant', 'assistant']);
    expect(JSON.stringify(projection.messages)).not.toContain('archived');
    expect(JSON.stringify(projection.messages)).toContain('retained');
    expect(JSON.stringify(projection.messages)).toContain('newer');
    expect(projection.retainedMessageCount).toBe(1);
  });

  it('fails open for malformed markers and ignores markers before a later native compaction', () => {
    const archived = { ...assistantEntry('archived'), id: 'archived', parentId: null } as SessionEntry;
    const malformed: SessionEntry = {
      type: 'custom_message',
      id: 'malformed',
      parentId: 'archived',
      timestamp: '2026-08-03T00:00:00.000Z',
      customType: CONTEXT_MESSAGE_TYPE,
      content: STRUCTURED_CHECKPOINT,
      display: false,
      details: {},
    };
    const malformedMessages = buildSessionContext([archived, malformed]).messages;
    const malformedProjection = projectContextMessages(malformedMessages, [archived, malformed]);
    expect(malformedProjection).toMatchObject({ messages: malformedMessages, invalidMarker: true });

    const native: SessionEntry = {
      type: 'compaction',
      id: 'native',
      parentId: 'malformed',
      timestamp: '2026-08-03T00:00:00.000Z',
      summary: 'native summary',
      firstKeptEntryId: 'archived',
      tokensBefore: 10,
    };
    const nativeMessages = buildSessionContext([archived, malformed, native]).messages;
    expect(projectContextMessages(nativeMessages, [archived, malformed, native])).toEqual({
      messages: nativeMessages,
      retainedMessageCount: 0,
    });
    expect(contextDetailsFromUnknown({})).toBeUndefined();
  });

  it('uses complete exec summaries across partial failures and only the selected branch', () => {
    const written = Array.from({ length: 55 }, (_, i) => `file-${i}`);
    const exec = {
      role: 'toolResult' as const,
      toolName: 'exec',
      toolCallId: 'run',
      timestamp: 1,
      content: [{ type: 'text' as const, text: 'files.write({path:"not-evidence"})' }],
      isError: true,
      details: {
        calls: [{ name: 'files.write', ok: true, args: { path: 'stale' } }],
        fileOperations: { read: ['a', 'a'], written, edited: ['large-edit'] },
      },
    };
    const completion = {
      role: 'custom' as const,
      customType: 'po-codemode-finished',
      display: true,
      timestamp: 2,
      content: 'finished',
      details: { result: { details: { fileOperations: { read: [], written: ['background'], edited: [] } } } },
    };
    expect(fileOperationsFromMessages([exec, completion])).toEqual({
      read: new Set(['a']),
      written: new Set([...written, 'background']),
      edited: new Set(['large-edit']),
    });
    expect([...fileOperationsFromMessages([exec]).written]).toEqual(written);
    expect([
      ...fileOperationsFromMessages([
        { ...exec, toolName: 'other' },
        { ...completion, customType: 'other' },
      ]).written,
    ]).toEqual([]);
  });

  it('falls back to successful legacy file calls only when the summary is missing or invalid', () => {
    const calls = [
      null,
      { name: 'files.read', ok: true, args: { path: 'a' } },
      { name: 'files.write', ok: true, args: { path: 'b' } },
      { name: 'files.edit', ok: true, args: { path: 'c' } },
      { name: 'files.write', ok: false, args: { path: 'blocked' } },
      { name: 'files.edit', ok: null, args: { path: 'unknown' } },
      { name: 'other.write', ok: true, args: { path: 'other' } },
    ];
    const files = fileOperationsFromMessages([
      {
        role: 'toolResult',
        toolName: 'exec',
        toolCallId: 'legacy',
        timestamp: 1,
        content: [],
        isError: false,
        details: { calls, fileOperations: { read: [1], written: ['invalid'], edited: [] } },
      },
    ]);
    expect(files).toEqual({ read: new Set(['a']), written: new Set(['b']), edited: new Set(['c']) });
  });

  it('extracts built-in file operations from assistant tool calls', () => {
    const assistant = assistantEntry('tools');
    if (assistant.type !== 'message' || assistant.message.role !== 'assistant') throw new Error('invalid fixture');
    assistant.message.content = [
      { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'src/read.ts' } },
      { type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'src/write.ts' } },
      { type: 'toolCall', id: 'edit', name: 'edit', arguments: { path: 'src/edit.ts' } },
    ];

    const fileOps = fileOperationsFromMessages([assistant.message]);
    expect([...fileOps.read]).toEqual(['src/read.ts']);
    expect([...fileOps.written]).toEqual(['src/write.ts']);
    expect([...fileOps.edited]).toEqual(['src/edit.ts']);
    const mixed = fileOperationsFromMessages([
      assistant.message,
      { role: 'toolResult', toolName: 'write', toolCallId: 'write', isError: true, content: [], timestamp: 1 },
      {
        role: 'toolResult',
        toolName: 'exec',
        toolCallId: 'exec',
        isError: false,
        content: [],
        timestamp: 2,
        details: { calls: [{ name: 'files.write', ok: true, args: { path: 'other.ts' } }] },
      },
    ]);
    expect([...mixed.written]).toEqual(['other.ts']);
  });
});

describe('native V4 checkpoint policy', () => {
  function assistant(id: string): NativePolicyEntry {
    const source = assistantEntry(id);
    if (source.type !== 'message') throw new Error('Expected assistant fixture');
    return { id, timestamp: 1, type: 'message', message: source.message };
  }
  function marker(retained: NativePolicyEntry): NativePolicyEntry {
    return {
      id: 'marker',
      timestamp: 2,
      type: 'message',
      message: {
        role: 'custom',
        customType: CONTEXT_MESSAGE_TYPE,
        content: STRUCTURED_CHECKPOINT,
        display: false,
        timestamp: 2,
        details: {
          readFiles: [],
          modifiedFiles: [],
          retainedMessages: policyEntryMessages(retained),
          poAutocompact: {
            version: 2,
            cycle: 1,
            pass: 2,
            requestId: 'native-request',
            snapshotLeafId: 'archived',
            tokensBefore: 100,
          },
        },
      },
    };
  }
  it('projects native hidden markers and retains newer messages without mutating history', () => {
    const retained = assistant('retained');
    const branch = [assistant('archived'), retained, marker(retained), assistant('newer')];
    const projection = projectContextMessages(branch.flatMap(policyEntryMessages), branch);
    expect(projection.messages.map((message) => message.role)).toEqual(['compactionSummary', 'assistant', 'assistant']);
    expect(JSON.stringify(projection.messages)).not.toContain('archived');
    expect(JSON.stringify(projection.messages)).toContain('retained');
    expect(JSON.stringify(projection.messages)).toContain('newer');
    expect(projection.marker?.requestId).toBe('native-request');
    expect(branch.map((entry) => entry.id)).toEqual(['archived', 'retained', 'marker', 'newer']);
    expect(latestCheckpointArtifactEntry(branch)?.id).toBe('marker');
    expect(checkpointSummaryFromEntry(branch[2])).toBe(STRUCTURED_CHECKPOINT);
  });
  it('omits staged native artifacts from retained model context', () => {
    const staged: NativePolicyEntry = {
      id: 'stage',
      timestamp: 2,
      type: 'custom',
      customType: CHECKPOINT_MESSAGE_TYPE,
      data: { summary: STRUCTURED_CHECKPOINT },
    };
    const branch = [assistant('snapshot'), staged, assistant('newer')];
    expect(checkpointSummaryFromEntry(latestCheckpointArtifactEntry(branch))).toBe(STRUCTURED_CHECKPOINT);
    expect(retainedMessagesAfterSnapshot(branch, 'snapshot')).toEqual(policyEntryMessages(branch[2]!));
    expect(retainedMessagesAfterSnapshot(branch, 'missing')).toEqual([]);
  });
  it('converts a native compaction artifact including its provided retained tail', () => {
    const retained = assistant('retained');
    const native: NativePolicyEntry = {
      id: 'compact',
      timestamp: 3,
      type: 'compaction',
      summary: 'native summary',
      tokensBefore: 100,
      retainedTail: policyEntryMessages(retained),
    };
    const branch = [assistant('archived'), marker(retained), native, assistant('newer')];
    const messages = [native, branch.at(-1)!].flatMap(policyEntryMessages);
    expect(messages.map((message) => message.role)).toEqual(['compactionSummary', 'assistant', 'assistant']);
    expect(JSON.stringify(messages)).not.toContain(STRUCTURED_CHECKPOINT);
    expect(projectContextMessages(messages, branch)).toEqual({ messages, retainedMessageCount: 0 });
    expect(checkpointSummaryFromEntry(native)).toBe('native summary');
  });
  it('waits for measured assistant usage after a native marker', () => {
    const retained = assistant('retained');
    expect(baselineUsageIsSettled([retained, marker(retained)])).toBe(false);
    expect(baselineUsageIsSettled([retained, marker(retained), assistant('newer')])).toBe(true);
    const aborted = assistantEntry('aborted', 'aborted');
    expect(baselineUsageIsSettled([marker(retained), aborted])).toBe(false);
  });
  it('fails open when a native marker has malformed details', () => {
    const invalid = marker(assistant('retained'));
    if (invalid.type !== 'message' || invalid.message.role !== 'custom') throw new Error('Expected marker');
    invalid.message.details = {};
    const messages = [invalid].flatMap(policyEntryMessages);
    expect(projectContextMessages(messages, [invalid])).toEqual({
      messages,
      invalidMarker: true,
      retainedMessageCount: 0,
    });
  });
  it('preserves native branch summaries without feeding custom state into model context', () => {
    const branch: NativePolicyEntry[] = [
      { id: 'state', timestamp: 1, type: 'custom', customType: 'state', data: {} },
      { id: 'branch', timestamp: 2, type: 'branch_summary', fromId: 'parent', summary: 'branch summary' },
    ];
    expect(branch.flatMap(policyEntryMessages)).toEqual([
      { role: 'branchSummary', timestamp: 2, fromId: 'parent', summary: 'branch summary' },
    ]);
  });
});
