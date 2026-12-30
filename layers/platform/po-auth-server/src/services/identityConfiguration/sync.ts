import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow } from '@agimon-ai/po-core/platform';

/**
 * Store a generated value privately and never replace one installed by another start. Used for the Node key wrap and
 * the issuer, which must stay the same across restarts and port changes.
 */
export async function readOrCreateFile(fs: FileSystem, file: string, create: () => string): Promise<string> {
  const existing = await fs.readTextFile(file, BACKGROUND_CONTEXT);
  if (existing.ok) return existing.value.trim();
  if (existing.error.code !== 'not_found') getOrThrow(existing);

  if (!fs.writeFileWithOptions || !fs.linkFile) {
    throw new Error('Host filesystem does not support atomic private file publication.');
  }
  const key = create();
  // Publish only the complete key, without replacing another concurrent startup's key.
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  getOrThrow(await fs.writeFileWithOptions(temporary, key, { flag: 'wx', mode: 0o600 }, BACKGROUND_CONTEXT));
  try {
    const published = await fs.linkFile(temporary, file, BACKGROUND_CONTEXT);
    if (published.ok) return key;
    if (published.error.code !== 'already_exists' && published.error.nativeCode !== 'EEXIST') getOrThrow(published);
    return getOrThrow(await fs.readTextFile(file, BACKGROUND_CONTEXT)).trim();
  } finally {
    getOrThrow(await fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT));
  }
}
