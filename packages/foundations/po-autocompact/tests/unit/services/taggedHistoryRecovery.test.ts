import { describe, expect, it } from 'vitest';

import { formatRuntimeState, steeringEnvelope } from '../../../src/services/autocompactRuntime';
import { checkpointSummaryFromEntry, stripTaggedHistoryBlock } from '../../../src/services/compactionPolicy';

const block =
  '<recoverable-tagged-history>\n- [entryId 3] subagent:result agent=po-scout\n</recoverable-tagged-history>';

describe('tagged history in compaction state', () => {
  it('never feeds an appended digest back into the next summary', () => {
    const first = '## Goal\nShip it';
    const stored = first + '\n\n' + block;
    expect(stripTaggedHistoryBlock(stored)).toBe(first);
    expect(checkpointSummaryFromEntry({ type: 'compaction', id: '5', summary: stored } as never)).toBe(first);
    // A second cycle stacks a fresh digest on a summary that never contains the old one.
    const second = stripTaggedHistoryBlock(first + '\n\n' + block + '\n\n' + block);
    expect(second).toBe(first);
  });

  it('renders the digest in runtime state and the steering envelope only when present', () => {
    const base = { contributions: [], contributionErrors: [] };
    expect(formatRuntimeState(base)).not.toContain('recoverable-tagged-history');
    expect(formatRuntimeState({ ...base, taggedHistory: block })).toContain(block);
    const steering = { contextContributions: { entries: [], errors: [] }, readFiles: [], modifiedFiles: [] };
    expect(steeringEnvelope(steering)).not.toContain('tagged-history-index');
    expect(steeringEnvelope({ ...steering, taggedHistory: block })).toContain('<tagged-history-index>');
  });
});
