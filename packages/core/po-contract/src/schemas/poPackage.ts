/** The manifest file a package root holds. */
export const PACKAGE_MANIFEST = 'package.json';

/** The package name Pi loads Po under, in every settings scope. */
export const PO_PACKAGE_NAME = '@agimon-ai/po';

/** The `name` field of manifest text, when it is a readable one. */
export function parseManifestName(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { name?: unknown };
    return typeof parsed.name === 'string' ? parsed.name : undefined;
  } catch {
    // Unparseable manifest text names no package.
    return undefined;
  }
}
