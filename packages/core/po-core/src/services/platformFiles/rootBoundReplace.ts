import { getOrThrow, type FileSystem } from '@agimon-ai/po-agent/env';
import { type PoGuardedFiles, RootBoundReplaceError } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { Effect } from 'effect';
import type { Path } from 'effect';
import { Digest } from 'effect/crypto';

import { fileMutationRunner } from '../serialRunner';
import { readBoundedFile, writeFileAtomic } from './index';

export { RootBoundReplaceError };

export interface RootBoundReplaceOptions {
  path: Pick<Path.Path, 'dirname' | 'join' | 'resolve' | 'isAbsolute'>;
  /** Canonical absolute root already admitted by the caller, not a client-selected directory. */
  root: string;
  relativePath: string;
  bytes: Uint8Array;
  expectedSha256: string;
  maxBytes: number;
  signal?: AbortSignal;
  /** The host's descriptor-checked local disk. When present it is used instead of `fileSystem`. */
  guardedFiles?: PoGuardedFiles;
  /** Injected virtual filesystem, for hosts without a local disk such as the edge. */
  fileSystem?: FileSystem;
}

const digest = (bytes: Uint8Array) =>
  Effect.runPromise(
    Digest.Digest.use((service) => service.digestHex(Digest.sha256, bytes)).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

/** Replace an existing regular file, never create a new target or grant an ambient write root. */
export async function replaceRootBoundFile(options: RootBoundReplaceOptions): Promise<string> {
  const { path, root, relativePath, expectedSha256, maxBytes, signal, guardedFiles, fileSystem } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid save limit.');
  if (options.bytes.byteLength > maxBytes)
    throw new RootBoundReplaceError({ message: 'File exceeds the save limit.', status: 413 });
  if (!/^[a-f0-9]{64}$/.test(expectedSha256))
    throw new RootBoundReplaceError({ message: 'A SHA-256 is required.', status: 400 });
  if (
    !path.isAbsolute(root) ||
    !relativePath ||
    relativePath.includes('\\') ||
    relativePath.includes('\0') ||
    /^[A-Za-z]:/u.test(relativePath) ||
    path.isAbsolute(relativePath) ||
    relativePath.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new RootBoundReplaceError({
      message: 'A relative file path under an admitted root is required.',
      status: 403,
    });
  if (guardedFiles === undefined && fileSystem === undefined)
    throw new Error('Root-bound replacement requires the host filesystem.');
  signal?.throwIfAborted();
  // Own the input across awaits, including while waiting for another save.
  const bytes = Uint8Array.from(options.bytes);

  const replacementDigest = await digest(bytes);
  if (guardedFiles !== undefined) {
    const realRoot = await guardedFiles.realpath(root);
    if (realRoot !== path.resolve(root))
      throw new RootBoundReplaceError({ message: 'The save root changed or contains a symlink.', status: 403 });
    const target = path.join(realRoot, relativePath);
    return fileMutationRunner.forKey(target)(async () => {
      signal?.throwIfAborted();
      await guardedFiles.replace({ target, bytes, expectedSha256, maxBytes, signal });
      return replacementDigest;
    });
  }

  const files = fileSystem as FileSystem;
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const target = path.join(root, relativePath);
  return fileMutationRunner.forKey(target)(async () => {
    signal?.throwIfAborted();
    if (
      getOrThrow(await files.canonicalPath(root, context)) !== path.resolve(root) ||
      getOrThrow(await files.canonicalPath(target, context)) !== target
    )
      throw new RootBoundReplaceError({ message: 'The save path changed or contains a symlink.', status: 403 });
    const info = getOrThrow(await files.fileInfo(target, context));
    if (info.kind !== 'file')
      throw new RootBoundReplaceError({ message: 'The save target is not a regular file.', status: 403 });
    if (info.size > maxBytes) throw new RootBoundReplaceError({ message: 'File exceeds the save limit.', status: 413 });
    if ((await digest(await readBoundedFile(files, target, maxBytes, context))) !== expectedSha256)
      throw new RootBoundReplaceError({
        message: 'This file changed elsewhere. Reopen it before saving.',
        status: 409,
      });
    signal?.throwIfAborted();

    await writeFileAtomic(files, target, bytes, context, path);
    return replacementDigest;
  });
}
