import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from '@agimon-ai/po-hashline/truncate';

// The edge build replaces this host composition with portable output operations.
export const CODEMODE_MAX_BYTES = 2 * 1024 * 1024;

export const defaultGrepOutput = {
  maxBytes: DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
};
