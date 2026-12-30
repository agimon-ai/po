// sync: documented Node-only package inspection API; CLI entry resolution is its caller.
import fs from 'node:fs';
import path from 'node:path';

import { PACKAGE_MANIFEST, parseManifestName } from '@agimon-ai/po-contract/poPackage';

/**
 * The `name` field of the manifest in a directory, when it has a readable one.
 */
export function manifestName(directory: string): string | undefined {
  let content: string;
  try {
    content = fs.readFileSync(path.join(directory, PACKAGE_MANIFEST), 'utf8');
  } catch {
    // A directory with no readable manifest simply is not a package root.
    return undefined;
  }
  return parseManifestName(content);
}
