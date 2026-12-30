export type DiNodeState = 'pending' | 'mounting' | 'active' | 'retiring' | 'retired' | 'failed';
export type DiSwapPolicy = 'overlap' | 'stop-first';
export interface DiDrainPolicy {
  readonly timeoutMs: number;
}
export interface DiUnresolvedRetirement {
  readonly generationId: number;
  readonly nodeKey: string;
  readonly reason: string;
}
