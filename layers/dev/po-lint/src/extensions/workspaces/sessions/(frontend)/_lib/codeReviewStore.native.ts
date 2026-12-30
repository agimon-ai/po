import { defineSessionStore } from '@agimon-ai/po-core/native';

import { api } from '../../../../../../generated/client.native';
import { CODE_REVIEW_CHANNEL } from '../../../../../constants/codeReview';
import type { CodeReviewRequestKind, CodeReviewView } from '../../../../../types/webCodeReview';

export interface CodeReviewSession {
  /** Absent until the session publishes its first view. */
  view?: CodeReviewView;
}

export const codeReview = defineSessionStore<CodeReviewSession>({});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The frame is published by this package's own session, but the parse gate is still the one place it enters. */
export function parseCodeReviewView(input: unknown): CodeReviewView | null {
  if (!isRecord(input)) return null;
  const { reviewer, reviewing, waiting, reviewed, failed, findings, followUpsPaused } = input;
  if (reviewer !== 'available' && reviewer !== 'unavailable' && reviewer !== 'disabled') return null;
  if (!Array.isArray(reviewing) || !Array.isArray(waiting) || !Array.isArray(findings)) return null;
  if (typeof reviewed !== 'number' || typeof failed !== 'number') return null;
  const { followUpsPaused: _paused, ...rest } = input;
  return {
    ...(rest as unknown as CodeReviewView),
    ...(followUpsPaused === true ? { followUpsPaused: true as const } : {}),
    reviewing: reviewing.filter(isRecord) as unknown as CodeReviewView['reviewing'],
    waiting: waiting.filter(isRecord) as unknown as CodeReviewView['waiting'],
    findings: findings.filter(
      (item) =>
        isRecord(item) &&
        typeof item.key === 'string' &&
        (item.fingerprint === undefined || typeof item.fingerprint === 'string') &&
        typeof item.ruleId === 'string' &&
        (item.reviewers === undefined ||
          (Array.isArray(item.reviewers) && item.reviewers.every((id) => typeof id === 'string'))),
    ) as unknown as CodeReviewView['findings'],
  };
}

export const codeReviewChannel = codeReview.channel<CodeReviewView>({
  channel: CODE_REVIEW_CHANNEL,
  parse: parseCodeReviewView,
  reduce: (current, view) => ({ ...current, view }),
});

/** The group is busy while a boundary is reviewing. */
export const codeReviewActivitySource = {
  subscribe(listener: () => void) {
    const subscription = codeReview.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  isActive(sessionId: string | null) {
    const view = codeReview.select(codeReview.store.state, sessionId).view;
    return view !== undefined && view.reviewing.length > 0;
  },
};

/** Ask Po about the selected findings. The session validates the keys again; this is only the app's half. */
export async function requestCodeReview(
  sessionId: string,
  kind: CodeReviewRequestKind,
  keys: string[],
  comment?: string,
): Promise<number> {
  const note = comment?.trim();
  const result = await api.session(sessionId).request({ body: { kind, keys, ...(note ? { comment: note } : {}) } });
  if (!result.ok) {
    if (result.status === 0) throw new Error('The app could not reach this session.');
    throw new Error(result.error || `The session answered ${String(result.status)}.`);
  }
  return result.data?.requested ?? 0;
}
