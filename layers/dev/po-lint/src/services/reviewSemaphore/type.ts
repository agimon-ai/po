export interface ReviewPermit {
  release(): void;
}

export interface ReviewSemaphore {
  acquire(signal: AbortSignal): Promise<ReviewPermit>;
  setLimit(limit: number): void;
  readonly active: number;
  readonly queued: number;
}
