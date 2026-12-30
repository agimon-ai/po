import type { QueueOptions } from './type';

/** Own the limiter slot for the entire chain, including repairs. Joined artifacts do not take slots. */
export function createStoryReviewQueue<T>(options: QueueOptions) {
  const jobs = new Map<string, { participants: Set<string>; controller: AbortController; promise: Promise<T> }>();
  return {
    listActiveWork: () => [...jobs.keys()].map((id) => ({ id, sessionId: options.sessionId, label: 'Story review' })),
    cancel: () => {
      for (const job of jobs.values()) job.controller.abort();
    },
    active: (key: string) => jobs.get(key),
    run(
      key: string,
      reviewId: string,
      check: (signal: AbortSignal) => Promise<void>,
      work: (signal: AbortSignal) => Promise<T>,
    ) {
      const active = jobs.get(key);
      if (active) return active.promise;
      const controller = new AbortController();
      const signal = AbortSignal.any([options.signal, controller.signal]);
      // The config service has no change notification. Re-read persisted authorization even while queued or awaiting a provider.
      let checking = false;
      const watch = setInterval(() => {
        if (checking || signal.aborted) return;
        checking = true;
        void check(signal)
          .catch(() => controller.abort())
          .finally(() => {
            checking = false;
          });
      }, 500);
      const promise = Promise.resolve()
        .then(async () => {
          const limiter = options.limiter();
          if (!limiter) throw new Error('Story review limiter unavailable.');
          const release = await limiter.acquire(options.sessionId, signal);
          try {
            signal.throwIfAborted();
            return await work(signal);
          } finally {
            release();
          }
        })
        .finally(() => {
          clearInterval(watch);
          jobs.delete(key);
          options.changed();
        });
      jobs.set(key, { controller, promise, participants: new Set([reviewId]) });
      options.changed();
      return promise;
    },
  };
}
