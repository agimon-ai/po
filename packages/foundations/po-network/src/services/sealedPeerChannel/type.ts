import type { SealedChannel } from '@agimon-ai/po-web-security/browser';

export interface PeerEpoch {
  readonly hostId: string;
  readonly linkGeneration?: string;
  readonly channel: SealedChannel;
  readonly expiresAt: number;
}
