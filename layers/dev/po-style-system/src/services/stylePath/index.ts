import type { Path } from 'effect';

/** Expose only the path operations shared by the local and Worker hosts. */
export type StyleSystemPath = Pick<Path.Path, 'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'>;

export function projectPath(source: StyleSystemPath): StyleSystemPath {
  const { dirname, isAbsolute, join, relative, resolve, sep } = source;
  return { dirname, isAbsolute, join, relative, resolve, sep };
}
