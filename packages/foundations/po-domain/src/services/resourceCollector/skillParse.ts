import type { JsonObject } from '../../types/resources';

export { splitFrontmatter } from '@agimon-ai/po-core/skills';

/** The last segment of the directory holding `filePath`, split on either separator so no host path module is needed. */
function parentDirectoryName(filePath: string): string {
  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  return segments.length >= 2 ? segments[segments.length - 2]! : '';
}

/**
 * The skill's declared name, or the name of the directory holding it.
 *
 * Pi falls back to the containing directory rather than rejecting the file
 * (dist/core/skills.js:245). Rejecting is worse than one missing skill here:
 * this walk feeds the whole resource collection, so a single unnamed SKILL.md
 * from a third-party plugin would fail session launch outright rather than
 * degrade.
 */
export function skillName(filePath: string, attributes: JsonObject): string {
  const declared = typeof attributes.name === 'string' ? attributes.name.trim() : '';
  if (declared) return declared;
  const fallback = parentDirectoryName(filePath);
  if (!fallback) throw new Error(`Resource requires a name: ${filePath}`);
  return fallback;
}
