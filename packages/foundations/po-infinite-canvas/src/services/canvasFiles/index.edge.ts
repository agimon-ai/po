import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';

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

/** The edge has only `po/fs`: create the parent, refuse a non-canonical folder or an existing file, then write. */
const createWorkspaceFile: CreateWorkspaceFile = async ({ path, root, relative, bytes, fileSystem, signal }) => {
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  if (getOrThrow(await fileSystem.canonicalPath(root, context)) !== root)
    throw new CanvasFileError({ message: 'The canvas folder root changed or contains a symlink.', status: 403 });
  const target = path.join(root, relative);
  const parent = path.dirname(target);
  getOrThrow(await fileSystem.createDir(parent, { recursive: true }, context));
  if (getOrThrow(await fileSystem.canonicalPath(parent, context)) !== parent)
    throw new CanvasFileError({ message: 'The canvas folder changed or contains a symlink.', status: 403 });
  if (getOrThrow(await fileSystem.exists(target, context)))
    throw new CanvasFileError({ message: 'A canvas file already exists at this path.', status: 409 });
  signal?.throwIfAborted();
  getOrThrow(await fileSystem.writeFile(target, bytes, context));
};

/** Create a new board in the workspace, session artifact folder, or session temporary folder; an existing file answers 409. */
export function createCanvasFile(
  context: CanvasFileContext,
  requested: unknown,
  document: unknown,
): Promise<CanvasWriteResult> {
  return createCanvasFileWith(createWorkspaceFile, context, requested, document);
}
