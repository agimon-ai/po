/** Past this, a file is listed as changed without content rather than snapshotted. */
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;

/** How much of a file is read before deciding it is binary. */
export const BINARY_SAMPLE_BYTES = 8192;
