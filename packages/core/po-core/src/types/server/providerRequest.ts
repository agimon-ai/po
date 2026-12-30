export type ProviderRequestObservation = {
  model: { provider: string; id: string; api: string };
  payload: unknown;
  laneKind: 'main' | 'child' | 'auxiliary';
  conversationId: string;
  cacheRetention: string;
  suffixCount: number;
  placement: string;
  resetReason?: string;
  contextFallback?: string;
};
