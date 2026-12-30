/** Reads what the Artifacts section shows from `generated-images/<label>-<sha12>.png` (see services/imagePromotion). */

const NAME_PATTERN = /^([a-z0-9-]+)-[0-9a-f]{12}\.png$/u;

/**
 * `a-red-fox-in-snow-ab12cd34ef56.png` reads `A red fox in snow`; variations of one prompt share it.
 * ponytail: the label is the agent's short slug, not the prompt; read the prompt from image metadata to title by it.
 */
export function imageTitle(name: string): string {
  const words = (NAME_PATTERN.exec(name)?.[1] ?? name.replace(/\.png$/u, '')).replace(/-+/gu, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}
