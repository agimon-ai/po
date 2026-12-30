/** The inner record, encoded before sealing with the existing client-to-host channel. */
export type PrivateRelayFrame = { exchangeId: number; sequence: number } & (
  | { kind: 'request' | 'reply' | 'chunk'; payload: Uint8Array }
  | { kind: 'end' | 'cancel' | 'credit' }
);
