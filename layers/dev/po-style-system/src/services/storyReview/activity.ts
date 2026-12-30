import type {
  ReviewerRegistration,
  ReviewerSnapshot,
  ReviewerState,
  ReviewFindingView,
} from '@agimon-ai/po-core/review';

import type { StoryReview } from './type';

export const STORY_REVIEWER_ID = 'story';
export const STORY_REVIEWER_LABEL = 'Story';

export function storyFindingFingerprint(storyPath: string, storyExport: string, title: string): string {
  return `${storyPath}::${storyExport}::${title}`;
}

export function mapStoryReviewFinding(row: StoryReview, finding: StoryReview['findings'][number]): ReviewFindingView {
  const title = finding.message;
  return {
    fingerprint: storyFindingFingerprint(row.provenance.storyPath, row.provenance.storyExport, title),
    severity: 'advisory',
    delivery: 'sent-once',
    title,
    ...(finding.ruleId ? { ruleRef: { id: finding.ruleId } } : {}),
    evidence: {
      kind: 'capture',
      reviewId: row.reviewId,
      ...(finding.frameId ? { frame: finding.frameId } : {}),
    },
  };
}

export interface StoryReviewerSnapshotInput {
  readonly root: string;
  readonly rows: readonly StoryReview[];
  readonly enabled: boolean;
  readonly checking: boolean;
  readonly now?: number;
}

function storyKey(row: StoryReview): string {
  return `${row.provenance.storyPath}\u0000${row.provenance.storyExport}\u0000${row.provenance.renderHostPath}`;
}

export function buildStoryReviewerSnapshot(input: StoryReviewerSnapshotInput): ReviewerSnapshot {
  const localRows = input.rows.filter((row) => row.provenance.checkoutRoot === input.root);
  const running = input.checking || localRows.some((row) => row.status === 'queued' || row.status === 'dispatched');
  const state: ReviewerState = !input.enabled ? 'off' : running ? 'checking' : 'clean';

  const latestCompleted = new Map<string, StoryReview>();
  for (const row of localRows) {
    if (row.status !== 'completed') continue;
    const key = storyKey(row);
    const previous = latestCompleted.get(key);
    if (
      !previous ||
      row.capturedAt > previous.capturedAt ||
      (row.capturedAt === previous.capturedAt && row.revision >= previous.revision)
    ) {
      latestCompleted.set(key, row);
    }
  }

  const findings: ReviewFindingView[] = [];
  if (input.enabled) {
    const seen = new Set<string>();
    for (const row of latestCompleted.values()) {
      for (const finding of row.findings) {
        const mapped = mapStoryReviewFinding(row, finding);
        if (seen.has(mapped.fingerprint)) continue;
        seen.add(mapped.fingerprint);
        findings.push(mapped);
      }
    }
  }

  const summary =
    state === 'off'
      ? 'Story review is off'
      : state === 'checking'
        ? 'Checking stories'
        : findings.length > 0
          ? `${findings.length} advisory ${findings.length === 1 ? 'suggestion' : 'suggestions'}`
          : latestCompleted.size > 0
            ? 'No story issues found'
            : 'Ready';

  const updatedAt = localRows.reduce((latest, row) => Math.max(latest, row.capturedAt), 0) || (input.now ?? Date.now());

  return {
    reviewerId: STORY_REVIEWER_ID,
    state,
    summary,
    findings,
    updatedAt,
  };
}

export interface StoryReviewerRegistrationOptions {
  readonly root: string;
  list(): Promise<readonly StoryReview[]>;
  subscribe(listener: () => void): () => void;
  isEnabled(): boolean;
  isChecking(): boolean;
  now?: () => number;
}

export function createStoryReviewerRegistration(options: StoryReviewerRegistrationOptions): ReviewerRegistration {
  return {
    id: STORY_REVIEWER_ID,
    label: STORY_REVIEWER_LABEL,
    escalateAfter: 'never',
    async snapshot() {
      const rows = await options.list();
      return buildStoryReviewerSnapshot({
        root: options.root,
        rows,
        enabled: options.isEnabled(),
        checking: options.isChecking(),
        now: options.now?.() ?? Date.now(),
      });
    },
    subscribe(listener) {
      return options.subscribe(listener);
    },
  };
}
