import { Duration, Effect } from 'effect';
import { useLayoutEffect, useRef, type RefObject } from 'react';

import { isEntryVisible, transcriptNavigationStep, type TranscriptUnit } from '../../lib/transcriptNavigation';
import { completeNoticeNavigation, peekPendingNoticeFocus, useInAppNotices } from '../../stores/inAppNoticeStore';
import {
  attachTranscriptReader,
  notifyTranscriptEntries,
  resolveTranscriptRequest,
} from '../../stores/transcriptEntryStore';

interface View {
  sessionId: string | null;
  authGeneration: string | undefined;
  scroller: RefObject<HTMLDivElement | null>;
  units: readonly TranscriptUnit[];
  retained: ReadonlyMap<string, string | undefined>;
  hasOlder: boolean;
  loadingOlder: boolean;
  page: () => boolean;
  pause: () => void;
  scroll: (index: number) => void;
  fallback: () => void;
}

function anchors(view: View) {
  const result = new Map<string, HTMLElement>();
  const root = view.scroller.current;
  if (root && view.retained.size)
    for (const card of root.querySelectorAll<HTMLElement>('[data-feedback-id]')) {
      const id = card.closest<HTMLElement>('[data-transcript-entry]')?.dataset.transcriptEntry;
      if (id && card.dataset.feedbackId && view.retained.get(id) === card.dataset.feedbackId) result.set(id, card);
    }
  return result;
}

function observe(view: View, visible: Set<string>) {
  const root = view.scroller.current;
  if (!root || !view.retained.size || typeof IntersectionObserver === 'undefined') return;
  let mounted = new Map<string, HTMLElement>();
  const observer = new IntersectionObserver(
    (records) => {
      for (const record of records) {
        const entryId = (record.target as HTMLElement).closest<HTMLElement>('[data-transcript-entry]')?.dataset
          .transcriptEntry;
        if (!entryId || mounted.get(entryId) !== record.target) continue;
        if (
          isEntryVisible(entryId, record.target, {
            entryId,
            target: record.target,
            isIntersecting: record.isIntersecting,
            intersectionRatio: record.intersectionRatio,
          })
        )
          visible.add(entryId);
        else visible.delete(entryId);
      }
      notifyTranscriptEntries();
    },
    { root, threshold: [0, Number.EPSILON] },
  );
  const sync = () => {
    const next = anchors(view);
    for (const [id, card] of mounted)
      if (next.get(id) !== card) {
        observer.unobserve(card);
        visible.delete(id);
      }
    for (const [id, card] of next) if (mounted.get(id) !== card) observer.observe(card);
    mounted = next;
    notifyTranscriptEntries();
  };
  const mutations = new MutationObserver(sync);
  mutations.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-feedback-id', 'data-transcript-entry'],
  });
  sync();
  return () => {
    mutations.disconnect();
    observer.disconnect();
    mounted.clear();
    visible.clear();
    notifyTranscriptEntries();
  };
}

export function useTranscriptNavigation(view: View) {
  const { sessionId, authGeneration, retained } = view;
  const { pendingFocus } = useInAppNotices();
  const generation = useRef(0);
  const claimed = useRef<{ intent: typeof pendingFocus; auth: string | undefined } | null>(null);
  useLayoutEffect(
    () => () => {
      generation.current++;
    },
    [sessionId, authGeneration],
  );
  const latest = useRef(view);
  const visible = useRef(new Set<string>());
  const unavailable = useRef(new Set<string>());
  useLayoutEffect(() => {
    latest.current = view;
  });
  useLayoutEffect(() => {
    if (!sessionId) return;
    unavailable.current.clear();
    const reader = {
      unavailable: unavailable.current,
      sessionId,
      visible: visible.current,
      requests: latest.current.retained,
      focus: (id: string) => navigate(id),
    };
    return attachTranscriptReader(reader);
  }, [sessionId, authGeneration, retained]);
  useLayoutEffect(() => {
    return sessionId ? observe(latest.current, visible.current) : undefined;
  }, [sessionId, authGeneration, retained, view.units.length > 0]);

  async function navigate(entryId: string | null, requestId?: string) {
    const token = ++generation.current;

    const started = Date.now();
    const deadline = started + 5000;
    let pagesRemaining = 5;
    let lastIndex = -1;
    while (token === generation.current) {
      const current = latest.current;
      const id = requestId ? (resolveTranscriptRequest(current.retained, requestId) ?? null) : entryId;
      if (!requestId && (!id || !current.retained.has(id))) return false;
      const card = id ? anchors(current).get(id) : undefined;
      const step = transcriptNavigationStep({
        current: true,
        entryId: id,
        unresolvedRequest: !!requestId,
        units: current.units,
        hasOlder: current.hasOlder,
        // On session switch the first snapshot and the retention source can arrive separately.
        loadingOlder: current.loadingOlder || (!!requestId && !id && Date.now() - started < 500 && !current.hasOlder),
        pagesRemaining,
        measuredEntryId: card?.getBoundingClientRect().height ? id : null,
        expired: Date.now() >= deadline,
      });
      if (step.kind === 'fallback' || step.kind === 'cancel') return false;
      if (step.kind === 'page') {
        current.pause();
        if (!current.page()) return false;
        pagesRemaining--;
      }
      if (step.kind === 'scroll' && lastIndex !== step.index) {
        lastIndex = step.index;
        current.pause();
        current.scroll(lastIndex);
      }
      if (step.kind === 'focus' && card) {
        current.pause();
        card.scrollIntoView({ block: 'center', behavior: 'instant' });
        card.focus({ preventScroll: true });
        if (document.activeElement !== card) return false;
        card.classList.add('ring-2', 'ring-po-green');
        window.setTimeout(() => card.classList.remove('ring-2', 'ring-po-green'), 1200);
        return true;
      }
      await Effect.runPromise(Effect.sleep(Duration.millis(50)));
    }
    return false;
  }
  useLayoutEffect(() => {
    if (
      !sessionId ||
      pendingFocus?.sessionId !== sessionId ||
      pendingFocus.ref?.kind !== 'feedback' ||
      !pendingFocus.ref.id
    )
      return;
    if (peekPendingNoticeFocus(sessionId) !== pendingFocus) return;
    if (claimed.current?.intent === pendingFocus && claimed.current.auth !== authGeneration) {
      completeNoticeNavigation(pendingFocus);
      return;
    }
    const claim = { intent: pendingFocus, auth: authGeneration };
    claimed.current = claim;
    let live = true;
    const requestId = pendingFocus.ref.id;
    const navigation = navigate(null, requestId);
    const token = generation.current;
    void navigation.then((success) => {
      if (!live || peekPendingNoticeFocus(sessionId) !== pendingFocus) return;
      if (!success && generation.current === token) {
        const id = resolveTranscriptRequest(latest.current.retained, requestId);
        if (id) {
          unavailable.current.add(id);
          notifyTranscriptEntries();
        }
        latest.current.fallback();
      }
      completeNoticeNavigation(pendingFocus);
    });
    return () => {
      live = false;

      // Let a StrictMode remount reclaim this exact intent before cancelling it.
      queueMicrotask(() => {
        if (claimed.current === claim) completeNoticeNavigation(pendingFocus);
      });
      generation.current++;
    };
  }, [sessionId, authGeneration, pendingFocus]);
  return () => {
    generation.current++;
  };
}
