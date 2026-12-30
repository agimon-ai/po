import type { StoryReviewDetail } from '../../../../../types/storyReviewApi';

export interface MatchedStoryReview {
  readonly row: StoryReviewDetail;
  readonly frameId?: string;
}

export function storyFindingFingerprint(storyPath: string, storyExport: string, title: string): string {
  return `${storyPath}::${storyExport}::${title}`;
}

function storyKey(row: StoryReviewDetail): string {
  return `${row.provenance.storyPath}\u0000${row.provenance.storyExport}\u0000${row.provenance.renderHostPath}`;
}

function isNewerReview(candidate: StoryReviewDetail, current: StoryReviewDetail): boolean {
  if (candidate.capturedAt !== current.capturedAt) return candidate.capturedAt > current.capturedAt;
  return candidate.revision >= current.revision;
}

export function matchStoryReviews(
  items: readonly StoryReviewDetail[],
  fingerprints: readonly string[],
): readonly MatchedStoryReview[] {
  if (items.length === 0 || fingerprints.length === 0) return [];

  const order = new Map<string, number>();
  for (const [index, fp] of fingerprints.entries()) {
    if (!order.has(fp)) order.set(fp, index);
  }

  const latestByStory = new Map<string, { row: StoryReviewDetail; rank: number; frameId?: string }>();
  for (const row of items) {
    let bestRank = Number.POSITIVE_INFINITY;
    let frameId: string | undefined;
    for (const finding of row.findings) {
      const fp = storyFindingFingerprint(row.provenance.storyPath, row.provenance.storyExport, finding.message);
      const rank = order.get(fp);
      if (rank === undefined) continue;
      if (rank < bestRank) {
        bestRank = rank;
        frameId = finding.frameId ?? row.provenance.frameManifest[0]?.frameId;
      }
    }
    if (!Number.isFinite(bestRank)) continue;

    const key = storyKey(row);
    const previous = latestByStory.get(key);
    if (!previous || isNewerReview(row, previous.row)) {
      latestByStory.set(key, { row, rank: bestRank, frameId });
    }
  }

  return Array.from(latestByStory.values())
    .sort(
      (a, b) => a.rank - b.rank || b.row.capturedAt - a.row.capturedAt || a.row.reviewId.localeCompare(b.row.reviewId),
    )
    .map(({ row, frameId }) => ({ row, ...(frameId ? { frameId } : {}) }));
}
