/** Harness extension name the main lane selects; lanes select their own. */
export const PO_HOST_EXTENSION = 'po.host';

/** Context ranges and documents leave memory one minute after their last use, so idle agents stay small. */
export const HARNESS_RETENTION = { contextRetentionMs: 60_000, documentRetentionMs: 60_000 } as const;
