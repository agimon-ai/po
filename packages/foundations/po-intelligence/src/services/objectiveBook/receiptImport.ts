import type { ObjectiveReceipt, ProfileObjective } from '../objectives/type';
import type { SessionObjectiveBook } from './session';

export interface ReceiptImportSource {
  /** Undefined while the applied profile or the conversation is not ready. */
  read(): Promise<
    { readonly objectives: readonly ProfileObjective[]; readonly receipts: readonly ObjectiveReceipt[] } | undefined
  >;
  /** Identifies the seat, so a new position imports again. Undefined without a position. */
  seat(): string | undefined;
}

/**
 * Keeps the book in step with this conversation's journal, which stays the only writer of profile objectives. Runs one
 * import at a time and skips one whose input did not change.
 */
export function createReceiptImport(
  book: Pick<SessionObjectiveBook, 'importReceipts'>,
  source: ReceiptImportSource,
  onResult: (result: { imported: number; unmatched: readonly string[] }) => void,
  onError: (error: unknown) => void,
): {
  request(): void;
  idle(): Promise<void>;
  /** Old names in this conversation's journal that match no objective. Shown, never guessed. */
  unmatched(): readonly string[];
  dispose(): void;
} {
  let last: string | undefined;
  let unmatched: readonly string[] = [];
  let requested = false;
  let disposed = false;
  let running: Promise<void> | undefined;
  const runOnce = async () => {
    const seat = source.seat();
    if (seat === undefined) return;
    const input = await source.read();
    if (disposed || input === undefined) return;
    const newest = input.receipts[0]?.receiptId;
    const key = JSON.stringify([seat, input.receipts.length, newest, input.objectives]);
    if (key === last) return;
    const result = await book.importReceipts(input.objectives, input.receipts);
    // Unavailable storage or a lost seat leaves nothing imported, so the next request tries again.
    if (result === undefined) return;
    last = key;
    unmatched = result.unmatched;
    if (result.imported > 0 || result.unmatched.length > 0) onResult(result);
  };
  const run = async () => {
    while (requested && !disposed) {
      requested = false;
      try {
        await runOnce();
      } catch (error) {
        onError(error);
      }
    }
  };
  return {
    request() {
      if (disposed) return;
      requested = true;
      running ??= run().finally(() => {
        running = undefined;
      });
    },
    idle: () => running ?? Promise.resolve(),
    unmatched: () => unmatched,
    dispose() {
      disposed = true;
    },
  };
}
