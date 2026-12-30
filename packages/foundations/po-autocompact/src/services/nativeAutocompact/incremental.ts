import { isStructuredCheckpoint, parseCheckpointDecision } from '../compactionPolicy';

// A tool result belongs to the preceding assistant call, including parallel calls.
function splitPoint(messages: readonly Record<string, unknown>[]): number {
  let best = 0;
  for (let index = 1; index < messages.length; index++) {
    if (messages[index]?.role === 'toolResult') continue;
    if (Math.abs(messages.length - 2 * index) < Math.abs(messages.length - 2 * best)) best = index;
  }
  return best;
}

/** Only publish the final checkpoint. A failed prefix, cancellation or unsplittable group aborts the whole cut. */
export async function incrementalSummary<
  T extends { messages: readonly Record<string, unknown>[]; signal?: AbortSignal; previousSummary?: string },
>(input: T, summarize: (part: T) => Promise<string>): Promise<string> {
  let splits = 0;
  const visit = async (part: T): Promise<string> => {
    part.signal?.throwIfAborted();
    try {
      const text = await summarize(part);
      part.signal?.throwIfAborted();
      return text;
    } catch (error) {
      part.signal?.throwIfAborted();
      if (!(error instanceof Error && 'code' in error && error.code === 'SUMMARY_INPUT_TOO_LARGE')) throw error;
      const index = splitPoint(part.messages);
      if (!index || ++splits > 31) throw error;
      const prefix = await visit({ ...part, messages: part.messages.slice(0, index) });
      const { summary } = parseCheckpointDecision(prefix);
      if (!isStructuredCheckpoint(summary)) throw new Error('Incomplete intermediate checkpoint.');
      return visit({ ...part, messages: part.messages.slice(index), previousSummary: summary });
    }
  };
  return visit(input);
}
