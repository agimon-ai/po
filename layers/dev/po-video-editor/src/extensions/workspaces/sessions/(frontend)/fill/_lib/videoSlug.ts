import { VIDEO_SLUG_CAMEL_BOUNDARY, VIDEO_SLUG_NON_WORD } from '../../../../../../constants/videoSlug';

/**
 * Client mirror of `@agimon-ai/po-scaffold`'s `kebabCase` filter (`scaffoldTemplates/index.ts:71-78`).
 * Pinned by unit test against `templates.preview(...)`.
 */
export function videoProjectSlug(title: string): string {
  return title
    .normalize('NFC')
    .replace(VIDEO_SLUG_CAMEL_BOUNDARY, '$1 $2')
    .split(VIDEO_SLUG_NON_WORD)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
    .join('-');
}
