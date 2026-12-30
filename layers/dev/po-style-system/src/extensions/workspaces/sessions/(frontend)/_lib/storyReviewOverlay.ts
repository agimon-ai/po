import { useSyncExternalStore } from 'react';
export type ReviewTarget = { sessionId: string; reviewId: string; frameId?: string };
let target: ReviewTarget | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish(next?: ReviewTarget) {
  target = next;
  listeners.forEach((listener) => listener());
}
export function openStoryReview(sessionId: string, reviewId: string, frameId?: string) {
  publish({ sessionId, reviewId, frameId });
}
export function closeStoryReview() {
  publish();
}
export function useReviewTarget(sessionId: string | null) {
  return useSyncExternalStore(
    subscribe,
    () => (target?.sessionId === sessionId ? target : undefined),
    () => undefined,
  );
}
