import type { QueuedSequenceView } from '../../../../../types/webRunners';

/** Queue snapshots contain sequences, not processes. Preserve server order. */
export function parseQueuedSequences(value: unknown): QueuedSequenceView[] {
  if (!Array.isArray(value)) return [];
  const sequences: QueuedSequenceView[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { id, name, queuedAt, stageIndex } = entry as Record<string, unknown>;
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      seen.has(id) ||
      typeof name !== 'string' ||
      !name.trim() ||
      typeof queuedAt !== 'string' ||
      !Number.isFinite(Date.parse(queuedAt)) ||
      typeof stageIndex !== 'number' ||
      !Number.isSafeInteger(stageIndex) ||
      stageIndex < 0
    )
      continue;
    seen.add(id);
    sequences.push({ id, name, queuedAt, stageIndex });
  }
  return sequences;
}
