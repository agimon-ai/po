export interface StoryReviewLimiter {
  /** Hold through completion, including cancellation cleanup. Release in finally. */
  acquire(sessionId: string, signal: AbortSignal): Promise<() => void>;
}
