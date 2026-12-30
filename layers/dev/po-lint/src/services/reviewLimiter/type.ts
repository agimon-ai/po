import type { ReviewPermit } from '../reviewSemaphore/type';

export interface ReviewLimiter {
  register(owner: string, limit?: number): () => void;
  acquire(signal: AbortSignal): Promise<ReviewPermit>;
  status(): { active: number; queued: number; limit: number | null };
}
