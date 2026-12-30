import { PO_FILE_LIMITS } from '@agimon-ai/po-core/platform';

export const MAX_CONTENT_BYTES = PO_FILE_LIMITS.r2MaxBytes;
/** Videos up to this size are served, but only through range requests of at most MAX_CONTENT_BYTES. */
export const MAX_RANGED_VIDEO_BYTES = PO_FILE_LIMITS.rangedVideoMaxBytes;
