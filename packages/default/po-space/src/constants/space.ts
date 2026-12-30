/** One read of a space file; matches the guarded artifact reader that serves it. */
export const MAX_CONTENT_BYTES = 25 * 1024 * 1024;
/** Videos up to this size are served, but only through range requests of at most MAX_CONTENT_BYTES. */
export const MAX_RANGED_VIDEO_BYTES = 128 * 1024 * 1024;
/** How often a visible Space page refreshes its list. */
export const SPACE_REFRESH_MS = 3000;
