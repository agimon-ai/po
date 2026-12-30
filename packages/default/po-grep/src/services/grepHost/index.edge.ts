import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from '@agimon-ai/po-hashline/truncate';

export const CODEMODE_MAX_BYTES = 1 * 1024 * 1024;

export const defaultGrepOutput = {
  maxBytes: DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
};
