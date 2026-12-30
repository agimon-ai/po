import { BACKGROUND_CONTEXT, fileMutationRunner, readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { computeReviewDigest } from '@agimon-ai/po-core/review';

import type { Ledger, LedgerOptions } from './type';

// The checksum covers the complete v1 snapshot, including counters and optional leases.
function decode(text: string): Ledger {
  const { checksum, ...state } = JSON.parse(text);
  if (state.version !== 1 || !Array.isArray(state.entries) || !state.salt || checksum !== computeReviewDigest(state))
    throw new Error('Invalid review freshness ledger.');
  return state;
}

export function createReviewFreshnessLedger(options: LedgerOptions) {
  const { fs, baseDirectory, sessionId } = options;
  const file = baseDirectory + '/' + encodeURIComponent(sessionId) + '.json';
  const run = fileMutationRunner.forKey(file);
  const write = (path: string, text: string) => writeFileAtomic(fs, path, text, BACKGROUND_CONTEXT, options.path);
  return <T>(operation: (state: Ledger) => T) =>
    run(async () => {
      const text = await readTextIfExists(fs, file, BACKGROUND_CONTEXT);
      let state: Ledger;
      if (text === undefined) state = { version: 1, salt: globalThis.crypto.randomUUID(), entries: [] };
      else {
        try {
          state = decode(text);
        } catch {
          // Preserve the original as a durable barrier: never confuse corruption with first use.
          await write(file + '.corrupt', text);
          throw new Error('Review freshness ledger corrupt or unsupported. Restore before retrying.');
        }
      }
      const before = JSON.stringify(state);
      const result = operation(state);
      if (before !== JSON.stringify(state)) {
        const snapshot = JSON.parse(JSON.stringify(state));
        const encoded = JSON.stringify({ ...snapshot, checksum: computeReviewDigest(snapshot) });
        if (encoded.length > 4_000_000) throw new Error('Review freshness ledger capacity reached.');
        await write(file, encoded);
      }
      return result;
    });
}
