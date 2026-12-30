import { existsSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PoPackageResource } from '@agimon-ai/po-contract';

/**
 * Absolute path of a file shipped by the calling package.
 *
 * Anchored on the nearest ancestor holding a `package.json`, which is the only
 * sentinel that is correct from `src/` and from `dist/` alike.
 */
export function packageResourcePath(moduleUrl: string | URL, file: string): string | undefined {
  let directory = path.dirname(fileURLToPath(moduleUrl));
  for (;;) {
    if (existsSync(path.join(directory, 'package.json'))) {
      const candidate = path.join(directory, file);
      return existsSync(candidate) ? candidate : undefined;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * Text of a file shipped by the calling package, or `''` when it is not there.
 * Empty rather than a placeholder, and never a throw.
 */
export async function readPackageResource(moduleUrl: string | URL, file: string): Promise<string> {
  let directory = path.dirname(fileURLToPath(moduleUrl));
  for (;;) {
    if (
      await access(path.join(directory, 'package.json')).then(
        () => true,
        () => false,
      )
    ) {
      try {
        return await readFile(path.join(directory, file), 'utf8');
      } catch {
        return '';
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return '';
    directory = parent;
  }
}

export const nodePackageResource: PoPackageResource = {
  path: packageResourcePath,
  read: readPackageResource,
};
