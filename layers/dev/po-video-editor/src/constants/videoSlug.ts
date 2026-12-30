/** Bounds for a new video project title. */
export const VIDEO_TITLE_MIN_LENGTH = 1;
export const VIDEO_TITLE_MAX_LENGTH = 120;

/**
 * Mirrors `@agimon-ai/po-scaffold`'s `words()` / `kebabCase` filter (`scaffoldTemplates/index.ts:71-78`).
 */
export const VIDEO_SLUG_CAMEL_BOUNDARY = /([\p{Ll}\p{N}])(\p{Lu})/gu;
export const VIDEO_SLUG_NON_WORD = /[^\p{L}\p{N}]+/u;
