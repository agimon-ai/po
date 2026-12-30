import type { Path } from 'effect';

/** Lexical operations shared by injected Effect Path and native synchronous readers. */
export type ConfigPath = Pick<
  Path.Path,
  'basename' | 'dirname' | 'isAbsolute' | 'join' | 'normalize' | 'relative' | 'resolve' | 'sep'
>;
