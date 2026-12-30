import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { TreeManifest, TreeManifestPort } from '../../types/treeManifest';
import { followedFileInfo } from '../followedFileInfo';
import { changedBetween, fingerprintOf, sizesDiffer } from '../manifestComparison';

/**
 * Fingerprints single files with the injected file system.
 */
export class NodeTreeManifestAdapter implements TreeManifestPort {
  constructor(private readonly files: FileSystem) {}

  async fingerprint(filePath: string): Promise<string | undefined> {
    const stat = await followedFileInfo(this.files, filePath);
    return stat.ok && stat.value.kind === 'file' ? fingerprintOf(stat.value.size, stat.value.mtimeMs) : undefined;
  }

  async modifiedAt(filePath: string): Promise<number | undefined> {
    const stat = await followedFileInfo(this.files, filePath);
    return stat.ok && stat.value.kind === 'file' ? stat.value.mtimeMs : undefined;
  }

  changed(before: TreeManifest, after: TreeManifest): string[] {
    return changedBetween(before, after);
  }

  sizeChanged(before: string | undefined, after: string | undefined): boolean {
    return sizesDiffer(before, after);
  }
}
