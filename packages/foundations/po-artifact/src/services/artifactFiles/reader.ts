import { type ArtifactFilesCapability, listArtifacts, openArtifact } from '.';
import type { ArtifactReadOptions, ArtifactWorkflowVisibility } from '../../types/artifacts';
import type { ArtifactPath } from './artifactPaths';

/** Host-owned filesystem only. Each call supplies its own admitted root and visibility. */
export function createArtifactReader(path: ArtifactPath, fs?: ArtifactFilesCapability) {
  return {
    list: (root: string, visible?: ArtifactWorkflowVisibility, signal?: AbortSignal, options?: ArtifactReadOptions) =>
      listArtifacts(path, root, visible, signal, fs, options),
    open: (
      root: string,
      relative: string | undefined,
      visible?: ArtifactWorkflowVisibility,
      options?: ArtifactReadOptions,
    ) => openArtifact(path, root, relative, visible, fs, options),
  };
}

export type ArtifactReader = ReturnType<typeof createArtifactReader>;
