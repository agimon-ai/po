import type { TrackedAsyncJob } from '../asyncJobTracker';

export interface StopScopeRunsOptions {
  reason: string;
  jobs: readonly TrackedAsyncJob[];
  stop: (runId: string, reason: string) => Promise<unknown>;
}

export interface StopScopeRunsResult {
  stopped: string[];
  unstoppable: string[];
}

function active(job: TrackedAsyncJob): boolean {
  return job.status === undefined || !new Set(['complete', 'completed', 'failed', 'paused', 'stopped']).has(job.status);
}

/**
 * Stops the live external runs of a session that ends. A native run is a conversation of the session's own
 * Harness and resumes with it, so it is left alone.
 */
export async function stopScopeRuns(options: StopScopeRunsOptions): Promise<StopScopeRunsResult> {
  const jobs = options.jobs.filter((job) => !job.native && active(job));
  const outcomes = await Promise.allSettled(jobs.map((job) => options.stop(job.runId, options.reason)));
  return {
    stopped: jobs.map((job) => job.runId),
    unstoppable: jobs.filter((_, index) => outcomes[index]?.status === 'rejected').map((job) => job.runId),
  };
}
