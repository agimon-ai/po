import { computeReviewDigest } from '@agimon-ai/po-core/review';

const slots = 64;

/** The caller binds the private session salt to the review scope and target. */
export function reviewSignature(text: string | undefined, salt: string): number[] | undefined {
  // Decline oversized drafts rather than match on a shared prefix.
  if (!text || !salt || text.length > 8192) return undefined;
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .replaceAll('ς', 'σ')
    .trim()
    .replace(/\s+/gu, ' ');
  const words = normalized.split(' ');
  const short = words.length < 32;
  const units = short ? Array.from(normalized) : words;
  const width = short ? 7 : 3;
  if (units.length > 512 || !/\p{L}/u.test(normalized)) return undefined;
  const shingles = new Set<string>();
  for (let i = width; i <= units.length; i++) {
    shingles.add(units.slice(i - width, i).join(short ? '' : ' '));
  }
  if (shingles.size < (short ? 64 : 30) || shingles.size < units.length / 2) return undefined;

  // Each SHA-256 supplies eight independent 32-bit ranks for the same shingle.
  const minima = Array<number>(slots).fill(0xffffffff);
  for (const shingle of shingles) {
    for (let offset = 0; offset < slots; offset += 8) {
      const digest = computeReviewDigest({ minHash: 1, salt, width, offset, shingle });
      for (let lane = 0; lane < 8; lane++) {
        const rank = Number.parseInt(digest.slice(lane * 8, lane * 8 + 8), 16);
        minima[offset + lane] = Math.min(minima[offset + lane]!, rank);
      }
    }
  }
  return minima;
}

/** Retry counters only. Supply unresolved rejected lineages in scope, newest first. */
export function similarRetry(
  signature: readonly number[] | undefined,
  candidates: readonly { lineageId: string; signature?: readonly number[] | undefined }[],
): string | undefined {
  if (signature?.length !== slots) return undefined;
  let best = 0;
  let second = 0;
  let winner: string | undefined;
  for (const candidate of candidates.slice(0, 32)) {
    const prior = candidate.signature;
    if (prior?.length !== slots) continue;
    const score = signature.filter((rank, i) => rank === prior[i]).length / slots;
    if (score > best) {
      second = best;
      best = score;
      winner = candidate.lineageId;
    } else {
      second = Math.max(second, score);
    }
  }
  return best >= 0.85 && best - second >= 0.1 ? winner : undefined;
}
