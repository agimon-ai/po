import type { StoryReviewLimiter } from '../storyReviewLimiter/type';
export interface QueueOptions {
  sessionId: string;
  signal: AbortSignal;
  limiter(): StoryReviewLimiter | undefined;
  changed(): void;
}
