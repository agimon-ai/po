export interface ReviewPermit {
  release(): void;
}

export interface ReviewSemaphore {
  acquire(signal: AbortSignal): Promise<ReviewPermit>;
}
