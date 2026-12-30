import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { ArtifactAccessError, createArtifactText } from '@agimon-ai/po-artifact/artifactFiles';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { PoConfinedWriteService } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

/**
 * Node host `po/confinedWrite` binding:
 * - Refuses non-POSIX platforms (e.g. win32) with 503.
 * - Stage-2 read-only `lstat` walk beneath `realpath(root)` rejects existing and dangling symlinks with 403.
 * - Writes via `createArtifactText(..., { mode: 0o644, dirMode: 0o755, createRoot: false })`.
 */
export function createNodeConfinedWrite(platform: string): PoConfinedWriteService {
  const assertSupported = (): void => {
    if (platform !== 'darwin' && platform !== 'linux') {
      throw new ArtifactAccessError({ message: 'Confined checkout writes require macOS or Linux.', status: 503 });
    }
  };

  return {
    async preflight(root: string, targets?: readonly string[]): Promise<void> {
      assertSupported();
      if (!targets || targets.length === 0) return;

      const fs = createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
        resolvePath: (base, target) => path.resolve(base, target),
      });
      let realRoot: string;
      try {
        realRoot = await fs.realpath(root);
        const rootStat = await fs.stat(realRoot);
        if (!rootStat.isDirectory()) {
          throw new ArtifactAccessError({ message: 'The checkout root is not a directory.', status: 403 });
        }
      } catch (error) {
        if (error instanceof ArtifactAccessError) throw error;
        const code = codeOf(error);
        if (code === 'ENOENT')
          throw new ArtifactAccessError({ message: 'The checkout root does not exist.', status: 404 });
        throw new ArtifactAccessError({ message: 'The checkout root cannot be accessed.', status: 403 });
      }

      for (const rawTarget of targets) {
        const relative = path.isAbsolute(rawTarget) ? path.relative(root, rawTarget) : rawTarget;
        const normalized = relative.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
        if (!normalized || normalized === '.') continue;
        const segments = normalized.split('/').filter(Boolean);
        let current = realRoot;
        for (const segment of segments) {
          if (segment === '.' || segment === '..') {
            throw new ArtifactAccessError({ message: 'Target path escapes the checkout root.', status: 400 });
          }
          current = path.join(current, segment);
          try {
            const stat = await fs.lstat(current);
            if (stat.isSymbolicLink()) {
              throw new ArtifactAccessError({
                message: 'Symlinks beneath the checkout root are not permitted.',
                status: 403,
              });
            }
          } catch (error) {
            if (error instanceof ArtifactAccessError) throw error;
            if (codeOf(error) === 'ENOENT') break;
            if (codeOf(error) === 'ENOTDIR') {
              throw new ArtifactAccessError({
                message: 'A path ancestor beneath the checkout root is not a directory.',
                status: 403,
              });
            }
            throw new ArtifactAccessError({
              message: 'Target path beneath the checkout root cannot be inspected.',
              status: 403,
            });
          }
        }
      }
    },

    async write(root: string, relativePath: string, content: string | Uint8Array): Promise<void> {
      assertSupported();
      await createArtifactText(path, root, relativePath, content, cliHost.files(), {
        mode: 0o644,
        dirMode: 0o755,
        createRoot: false,
      });
    },
  };
}
