import type { Path } from 'effect';

/** Use the lexical operations of the host that owns the files. */
export function requirePath(path: Path.Path | undefined): Path.Path {
  if (!path) throw new Error('This operation requires the host Path service.');
  return path;
}
