import type { OutboxComposer, ReplacementRecord } from './offlineOutboxStore';

export type Resolution = 'undo' | 'restore-original' | 'keep-draft';

// Only live, store-issued records can resolve a replacement. Keep the explicit
// conflict choices internal, separate from the public strict Undo contract.
export const pendingReplacements = new WeakMap<
  ReplacementRecord,
  (composer: OutboxComposer, choice: Resolution) => Promise<boolean>
>();

export function resolveReplacementConflict(
  record: ReplacementRecord,
  composer: OutboxComposer,
  choice: Exclude<Resolution, 'undo'>,
): Promise<boolean> {
  return pendingReplacements.get(record)?.(composer, choice) ?? Promise.resolve(false);
}
