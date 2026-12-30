import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
export { sanitizeSyncLabel } from './syncLabel';

export async function resolveSkillCacheDirectory(
  repositoryRoot: string,
  homeDirectory: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path: Path.Path,
  _fileSystem?: FileSystem,
): Promise<string> {
  if (!homeDirectory?.startsWith('/') || !repositoryRoot.startsWith('/'))
    throw new Error('Tenant home and repository are required.');
  return path.join(
    poHomeDirectory(homeDirectory, environment, path),
    'cache',
    'skills',
    encodeURIComponent(path.normalize(repositoryRoot)),
  );
}
