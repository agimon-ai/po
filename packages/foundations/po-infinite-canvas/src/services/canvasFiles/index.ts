import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import { createCanvasFileWith, type CreateWorkspaceFile } from './canvasPaths';
import type { CanvasFileContext, CanvasWriteResult } from './type';

export {
  readCanvasFile,
  readCanvasRevision,
  resolveCanvasLocation,
  saveArtifactPng,
  sha256Hex,
  toCanvasFileError,
  writeCanvasFile,
} from './canvasPaths';

/** Exclusive, no-follow create delegated to the host guarded-files service; refuses when unbound. */
const createWorkspaceFile: CreateWorkspaceFile = async ({ path, root, relative, bytes, guardedFiles, signal }) => {
  signal?.throwIfAborted();
  if (!guardedFiles?.createExclusive)
    throw new CanvasFileError({ message: 'Secure canvas saves require guarded file access.', status: 403 });
  await guardedFiles.createExclusive(root, path.join(root, relative), bytes);
};

/** Create a new board in the workspace, session artifact folder, or session temporary folder; an existing file answers 409. */
export function createCanvasFile(
  context: CanvasFileContext,
  requested: unknown,
  document: unknown,
): Promise<CanvasWriteResult> {
  return createCanvasFileWith(createWorkspaceFile, context, requested, document);
}
