/**
 * Pure roving-tabindex navigation for horizontal bar charts and segmented lists.
 * Returns the next focused index or `undefined` when the key is not a roving key.
 */
export function nextRovingIndex(current: number, length: number, key: string): number | undefined {
  if (length <= 0) return undefined;
  const clamped = Math.max(0, Math.min(length - 1, current));
  if (key === 'ArrowLeft') return Math.max(0, clamped - 1);
  if (key === 'ArrowRight') return Math.min(length - 1, clamped + 1);
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return undefined;
}
