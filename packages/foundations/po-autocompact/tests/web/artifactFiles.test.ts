import { describe, expect, it } from 'vitest';

import {
  compactionEpochs,
  compactionFileLabel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactFiles';

const file = (path: string, modifiedAt: number) => ({ path, name: path.split('/').at(-1)!, modifiedAt });

describe('compactionEpochs', () => {
  it('puts the current conversation first and sorts epochs by number, not text', () => {
    const epochs = compactionEpochs([
      file('compaction/epoch-2/summary.md', 1),
      file('compaction/epoch-10/checkpoint-1.md', 2),
      file('compaction/epoch-10/summary.md', 3),
      file('compaction/in-epoch/checkpoint-2.md', 4),
      file('compaction/epoch-9/summary.md', 5),
    ]);
    expect(epochs.map(({ title }) => title)).toEqual([
      'Current conversation',
      'Compaction 10',
      'Compaction 9',
      'Compaction 2',
    ]);
    expect(epochs[1]!.files.map(({ name }) => name)).toEqual(['summary.md', 'checkpoint-1.md']);
  });

  it('labels summaries and checkpoints', () => {
    expect(compactionFileLabel('summary.md')).toBe('Summary');
    expect(compactionFileLabel('checkpoint-12.md')).toBe('Checkpoint 12');
  });
});
