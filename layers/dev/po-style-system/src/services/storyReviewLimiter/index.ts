import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect } from 'effect';

import type { StoryReviewLimiter } from './type';

export const STORY_REVIEW_LIMITER_CONTRACT = defineServiceContract<StoryReviewLimiter>()('po/story-review-limiter', {
  scope: 'host',
  description: 'Acquire cancellable Story review permits shared across sessions on this host.',
});

/** FIFO among eligible sessions: a session at its cap cannot block the third host slot. */
export function createStoryReviewLimiter(): StoryReviewLimiter {
  const active = new Map<string, number>();
  let total = 0;
  const waiting = new Set<() => void>();
  return {
    async acquire(sessionId, signal) {
      signal.throwIfAborted();
      if (waiting.size >= 128) throw new Error('The Story review queue is full.');
      return runAtBoundary(
        Effect.callback<() => void, Cause.UnknownError>((resume) => {
          const abort = () => {
            waiting.delete(admit);
            resume(Effect.fail(new Cause.UnknownError(signal.reason)));
          };
          const admit = () => {
            if (signal.aborted) return abort();
            const count = active.get(sessionId) ?? 0;
            if (total >= 3 || count >= 2) return;
            waiting.delete(admit);
            signal.removeEventListener('abort', abort);
            total++;
            active.set(sessionId, count + 1);
            let released = false;
            resume(
              Effect.succeed(() => {
                if (released) return;
                released = true;
                total--;
                const remaining = active.get(sessionId)! - 1;
                if (remaining) active.set(sessionId, remaining);
                else active.delete(sessionId);
                for (const next of waiting) {
                  next();
                  if (total >= 3) break;
                }
              }),
            );
          };
          waiting.add(admit);
          signal.addEventListener('abort', abort, { once: true });
          admit();
          return Effect.sync(() => {
            waiting.delete(admit);
            signal.removeEventListener('abort', abort);
          });
        }),
      ).catch((error: unknown) => {
        if (signal.aborted) throw signal.reason;
        throw error;
      });
    },
  };
}
