import { defineSessionStore } from '@agimon-ai/po-core/native';
import type { ReviewView } from '@agimon-ai/po-core/native';

import { review as reviewApi } from '../../../../../../generated/client.native';
import { REVIEW_ACTIVITY_CHANNEL } from '../../../../../constants/reviewActivity';
import type { ReviewActionResponse } from '../../../../../types/apiRoutes';
import { attentionCount, isBusy, parseReviewView, type ReviewSession } from './reviewModel';

export const review = defineSessionStore<ReviewSession>({});

export const reviewChannel = review.channel<ReviewView>({
  channel: REVIEW_ACTIVITY_CHANNEL,
  parse: parseReviewView,
  reduce: (current, view) => ({ ...current, view }),
});

const current = (sessionId: string | null) => review.select(review.store.state, sessionId).view;

const subscribe = (listener: () => void) => {
  const subscription = review.store.subscribe(listener);
  return () => subscription.unsubscribe();
};

/** The dock icon turns busy while a reviewer is checking or fixing. */
export const reviewActivitySource = {
  subscribe,
  isActive: (sessionId: string | null) => isBusy(current(sessionId)),
};

/** Items that need the person, without goal decisions already counted through Approval. */
export const reviewAttentionSource = {
  subscribe: (_sessionId: string, listener: () => void) => subscribe(listener),
  getSnapshot: (sessionId: string) => attentionCount(current(sessionId)),
};

export type ReviewAction = 'guidance' | 'accept' | 'undoAccept' | 'request';

export interface ReviewActionOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string;
}

/** Run one Review action. Every answer carries the fresh view, which replaces the stored one. */
export async function runReviewAction(
  sessionId: string,
  action: ReviewAction,
  body: Record<string, unknown>,
): Promise<ReviewActionOutcome> {
  const result = await reviewApi.session(sessionId)[action]({ body });
  const data = (result.ok ? result.data : (result as { data?: unknown }).data) as ReviewActionResponse | undefined;
  const view = parseReviewView(data?.view);
  if (view) review.update(sessionId, (current) => ({ ...current, view }));
  if (result.ok) return { ok: true, status: result.status };
  if (result.status === 0) return { ok: false, status: 0, error: 'Po could not reach this session.' };
  return {
    ok: false,
    status: result.status,
    error: data?.error ?? result.error ?? 'The session answered ' + String(result.status) + '.',
  };
}
