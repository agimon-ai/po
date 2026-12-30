/**
 * Orders what the Artifacts section shows from the files compaction history writes:
 * `compaction/epoch-<n>/{summary,checkpoint-<n>}.md` and `compaction/in-epoch/checkpoint-<n>.md` (see services/compactionHistory).
 */

const CURRENT = 'in-epoch';

export interface CompactionEpoch<Item> {
  epoch: string;
  title: string;
  files: Item[];
}

/** `epoch-<n>` gives n, the current conversation ranks first, anything else ranks last (-1) and keeps its own name. */
const epochNumber = (epoch: string) =>
  epoch === CURRENT ? Number.POSITIVE_INFINITY : Number(/^epoch-(\d+)$/u.exec(epoch)?.[1] ?? -1);

const epochTitle = (epoch: string) => {
  if (epoch === CURRENT) return 'Current conversation';
  const n = epochNumber(epoch);
  return n < 0 ? epoch : `Compaction ${n}`;
};

/** The current conversation first, then compactions newest first, each summary above its newest checkpoints. */
export function compactionEpochs<Item extends { path: string; name: string; modifiedAt: number }>(
  items: readonly Item[],
): CompactionEpoch<Item>[] {
  const epochs = new Map<string, Item[]>();
  for (const item of items) {
    const epoch = item.path.split('/')[1] ?? '';
    epochs.set(epoch, [...(epochs.get(epoch) ?? []), item]);
  }
  return [...epochs]
    .sort(([a], [b]) => epochNumber(b) - epochNumber(a))
    .map(([epoch, files]) => ({
      epoch,
      title: epochTitle(epoch),
      files: [...files].sort((a, b) =>
        a.name === 'summary.md' ? -1 : b.name === 'summary.md' ? 1 : b.modifiedAt - a.modifiedAt,
      ),
    }));
}

export function compactionFileLabel(name: string): string {
  if (name === 'summary.md') return 'Summary';
  const n = /^checkpoint-(\d+)\.md$/u.exec(name)?.[1];
  return n === undefined ? name : `Checkpoint ${n}`;
}
