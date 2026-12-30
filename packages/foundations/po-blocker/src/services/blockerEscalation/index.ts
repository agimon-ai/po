import type { BlockerSchema } from '../blockerStore/storage';

export function retryDelay(policy: BlockerSchema['policies'], attempts: number, random: number) {
  const jitter = 1 + ((random * 2 - 1) * policy.jitter_percent) / 100;
  return Math.min(
    policy.max_retry_ms,
    Math.max(1, Math.round(policy.first_retry_ms * policy.backoff_factor ** attempts * jitter)),
  );
}
