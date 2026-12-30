import type { TxRef } from 'effect';

export interface PublicationSlot {
  readonly state: TxRef.TxRef<{ value: unknown; revision: number }>;
}

export interface PublicationFence {
  readonly slot: PublicationSlot;
  readonly revision: number;
  readonly expected: unknown;
}
