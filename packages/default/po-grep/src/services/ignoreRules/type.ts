import type { GlobRule } from '../globMatcher';

/** The text of each ignore file one directory holds. */
export interface IgnoreFiles {
  readonly gitignore?: string;
  readonly ignore?: string;
  readonly rgignore?: string;
}

/** The rules of one ignore file and the directory they are relative to. */
export interface IgnoreLayer {
  readonly base: string;
  /** A `.gitignore`, which only applies inside a git repository. */
  readonly git: boolean;
  readonly rules: readonly GlobRule[];
}

/** Every ignore file read on the way down to a directory, shallowest first. */
export interface IgnoreState {
  readonly layers: readonly IgnoreLayer[];
  /** This directory or one above it holds a `.git`. */
  readonly insideGit: boolean;
}
