/** One bounded slice supplied to the log and screen followers. */
export interface OutputPart {
  bytes: Uint8Array;
  start: number;
  offset: number;
  generation?: string;
  reset: boolean;
  exists: boolean;
  hasMore: boolean;
  size: number;
  ended?: boolean;
  incomplete?: boolean;
  truncated?: boolean;
}
