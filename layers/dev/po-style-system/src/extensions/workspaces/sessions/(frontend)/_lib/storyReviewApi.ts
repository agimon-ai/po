import type { ApiResult, SessionStore, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import type { storyReview } from '../../../../../../generated/client';
import type { PersonDisposition, StoryReviewDetail, StoryRequest } from '../../../../../types/storyReviewApi';

type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string };
const failure = (status = 0) => ({ ok: false as const, status, error: 'Story review unavailable.' });
async function call<T>(send: () => Promise<ApiResult<T>>): Promise<Result<T>> {
  try {
    const result = await send();
    return result.ok || result.error ? result : failure(result.status);
  } catch {
    return failure();
  }
}

type Revision = Pick<
  StoryReviewDetail,
  'reviewId' | 'artifactId' | 'revision' | 'targetApprovalStatus' | 'status' | 'stale'
>;
function parse(input: unknown): Revision | null {
  if (!input || typeof input !== 'object') return null;
  const row = input as Partial<StoryReviewDetail>;
  const counts = row.findingCounts;
  if (!counts || ![counts.error, counts.warn, counts.human].every((n) => Number.isSafeInteger(n) && n >= 0))
    return null;
  return typeof row.reviewId === 'string' &&
    typeof row.artifactId === 'string' &&
    typeof row.status === 'string' &&
    typeof row.stale === 'boolean' &&
    typeof row.targetApprovalStatus === 'string' &&
    typeof row.revision === 'number' &&
    Number.isSafeInteger(row.revision) &&
    row.revision >= 0
    ? {
        reviewId: row.reviewId,
        artifactId: row.artifactId,
        status: row.status,
        stale: row.stale,
        targetApprovalStatus: row.targetApprovalStatus,
        revision: row.revision,
      }
    : null;
}
function isDetail(row: StoryReviewDetail) {
  return (
    parse(row) !== null &&
    row.humanApproval === 'not-granted' &&
    Array.isArray(row.findings) &&
    Array.isArray(row.dispositions) &&
    Array.isArray(row.provenance?.frameManifest) &&
    Array.isArray(row.provenance.incompleteEvidence)
  );
}
export interface ReviewState {
  items: StoryReviewDetail[];
  error: string | null;
  loading: boolean;
  pending?: symbol;
  generation?: string;
  changes: ReadonlyMap<string, Revision>;
}
export const initialReviews: ReviewState = { items: [], loading: false, error: null, changes: new Map() };

export function createStoryReviewStore(
  store: SessionStore<ReviewState>,
  api: typeof storyReview,
  encode: (bytes: Uint8Array) => string,
) {
  const storyReviewChannel = store.channel({
    channel: 'style_review',
    parse,
    reduce(current, row) {
      const saved = current.items.find((item) => item.reviewId === row.reviewId);
      if (saved && saved.revision > row.revision) return current;
      const previous = current.changes.get(row.reviewId) ?? saved;
      // Target decisions can change without advancing the advisory review revision.
      if (
        previous &&
        (previous.revision > row.revision ||
          (previous.revision === row.revision &&
            previous.targetApprovalStatus === row.targetApprovalStatus &&
            previous.status === row.status &&
            previous.stale === row.stale))
      )
        return current;
      return { ...current, changes: new Map(current.changes).set(row.reviewId, row), pending: undefined };
    },
  });
  async function refresh(sessionId: string, generation?: string) {
    const pending = Symbol();
    store.update(sessionId, (current) => ({
      ...current,
      items: current.generation === generation ? current.items : [],
      loading: true,
      error: null,
      pending,
      generation,
    }));
    const result = await call(() => api.session(sessionId).list());
    store.update(sessionId, (current) => {
      if (current.pending !== pending) return current;
      const settled = { ...current, pending: undefined, loading: false };
      if (
        !result.ok ||
        result.data?.sessionId !== sessionId.slice(sessionId.indexOf('/') + 1) ||
        !Array.isArray(result.data.items)
      )
        return { ...settled, items: [], error: result.ok ? failure().error : result.error };
      const previous = new Map(current.items.map((item) => [item.reviewId, item]));
      const items: StoryReviewDetail[] = [];
      for (const item of result.data.items) {
        if (!isDetail(item)) return { ...settled, items: [], error: failure().error };
        const old = previous.get(item.reviewId);
        const floor = current.changes.get(item.reviewId)?.revision ?? 0;
        if (item.revision < floor && (!old || old.revision < floor))
          return { ...settled, items: [], error: failure().error };
        items.push(old && old.revision > item.revision ? old : item);
      }
      return { ...settled, items };
    });
  }
  const subscribe = (notify: () => void) => {
    const subscription = store.store.subscribe(notify);
    return () => subscription.unsubscribe();
  };
  function useStoryReviews(sessionId: string | null | undefined, live?: WebPluginSlotProps['ownerLiveStatus']) {
    const read = () => store.select(store.store.state, sessionId ?? null);
    const state = useSyncExternalStore(subscribe, read, read);
    const denied = live?.authorization === 'denied' || live?.authorization === 'unknown';
    const generation = live?.authGeneration;
    const retry = useCallback(async () => {
      if (!sessionId) return;
      if (denied) {
        store.drop(sessionId);
        return;
      }
      await refresh(sessionId, generation);
    }, [sessionId, generation, denied]);
    useEffect(() => {
      void retry();
    }, [retry, live?.connection, live?.freshness, state.changes]);
    const visible = !denied && generation === state.generation;
    return {
      items: visible ? state.items : initialReviews.items,
      loading: !denied && state.loading,
      error: denied ? failure().error : state.error,
      refresh: retry,
    };
  }
  async function readStoryFrame(sessionId: string, id: string, frameId: string): Promise<Result<string>> {
    try {
      const result = await api.session(sessionId).frame({ params: { id, frameId } });
      if (!result.ok) return failure(result.status);
      if (result.response.headers.get('content-type')?.split(';')[0] !== 'image/png') return failure(422);
      const bytes = new Uint8Array(await result.response.arrayBuffer());
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) return failure(422);
      return { ok: true, data: 'data:image/png;base64,' + encode(bytes) };
    } catch {
      return failure();
    }
  }
  return {
    storyReviewChannel,
    useStoryReviews,
    readStoryFrame,
    readStoryReview: async (sessionId: string, id: string) => {
      const result = await call(() => api.session(sessionId).detail({ params: { id } }));
      return result.ok && (!isDetail(result.data) || result.data.reviewId !== id) ? failure() : result;
    },
    requestStoryReview: (sessionId: string, { reviewId: id, ...body }: StoryRequest) =>
      call(() => api.session(sessionId).requests({ params: { id }, body })),
    disposeStoryFinding: (sessionId: string, { reviewId: id, ...body }: PersonDisposition) =>
      call(() => api.session(sessionId).dispositions({ params: { id }, body })),
    rerunStoryReview: (sessionId: string, id: string) => call(() => api.session(sessionId).rerun({ params: { id } })),
  };
}
