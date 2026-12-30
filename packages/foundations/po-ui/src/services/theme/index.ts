import { type FileSystem, getOrThrow, type PoPlatform } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { FooterTextColor } from '../../schemas/footer';
import { DEFAULT_THEME_FILE_MODE, defaultThemeFile } from './defaultTheme';

export { DEFAULT_THEME, DEFAULT_THEME_NAME } from './defaultTheme';

const AGENT_IDENTITY_COLORS = [
  'accent',
  'mdCode',
  'toolDiffAdded',
  'warning',
  'mdHeading',
  'syntaxNumber',
] as const satisfies readonly FooterTextColor[];

function agentIdentityColorIndex(identity: string): number {
  let hash = 2_166_136_261;
  for (const character of identity) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % AGENT_IDENTITY_COLORS.length;
}

/** Stable semantic color shared by every UI surface that identifies an agent run. */
export function agentIdentityColor(identity: string): FooterTextColor {
  return AGENT_IDENTITY_COLORS[agentIdentityColorIndex(identity)]!;
}

/**
 * Prefer the identity's stable color, then walk the palette to avoid reusing a
 * color already visible on the same surface. Once every color is occupied,
 * reuse the stable preference rather than changing existing assignments.
 */
export function allocateAgentIdentityColor(identity: string, occupied: ReadonlySet<FooterTextColor>): FooterTextColor {
  const preferredIndex = agentIdentityColorIndex(identity);
  for (let offset = 0; offset < AGENT_IDENTITY_COLORS.length; offset++) {
    const color = AGENT_IDENTITY_COLORS[(preferredIndex + offset) % AGENT_IDENTITY_COLORS.length]!;
    if (!occupied.has(color)) return color;
  }
  return AGENT_IDENTITY_COLORS[preferredIndex]!;
}

/** Writes the default theme into `temporaryDirectory` through `fs`, readable by its owner only, and returns its path. */
export async function writeDefaultThemeFile(
  fs: FileSystem,
  temporaryDirectory: string,
  context: Parameters<FileSystem['writeFile']>[2],
  hostPath: Path.Path,
  hostProcess: Pick<NonNullable<PoPlatform['hostProcess']>, 'setFileMode'>,
): Promise<string> {
  const { path, content } = defaultThemeFile(temporaryDirectory, hostPath);
  getOrThrow(await fs.writeFile(path, content, context));
  await hostProcess.setFileMode?.(path, DEFAULT_THEME_FILE_MODE);
  return path;
}
