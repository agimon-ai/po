/** An exact, host-owned receipt address. Provider IDs are not event cursor positions. */
export interface PoRequestReceiptKey {
  namespace: string;
  activationId: string;
  requestId: string;
}

export interface PoRequestReceipt extends PoRequestReceiptKey {
  fingerprint: string;
  destination: string;
  transactionId: string;
  outcome: 'reserved' | 'admitted' | 'rejected' | 'uncertain';
}

export interface PoRequestReceiptReservation extends PoRequestReceiptKey {
  /** Lowercase SHA-256 of the authoritative request text, never the full transcript. */
  fingerprint: string;
  destination: string;
  transactionId: string;
}

export type PoRequestReceiptReserveResult =
  | { kind: 'reserved'; token: string }
  | { kind: 'existing'; receipt: PoRequestReceipt }
  | { kind: 'conflict'; receipt: PoRequestReceipt };

/** A host-only receipt capability. A reservation is not an execution receipt. */
export interface PoRequestReceipts {
  reserve(request: PoRequestReceiptReservation): Promise<PoRequestReceiptReserveResult>;
  lookup(key: PoRequestReceiptKey): Promise<PoRequestReceipt | undefined>;
  finish(
    request: PoRequestReceiptKey & { token: string; outcome: 'admitted' | 'rejected' | 'uncertain' },
  ): Promise<PoRequestReceipt>;
}
