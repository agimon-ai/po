import { Effect, type Path } from 'effect';
import { path } from 'virtual:po-worker-path';

import type { PathModuleLike } from './sessionPath';

export const scriptPath: PathModuleLike = {
  ...path,
  delimiter: ':',
};
(scriptPath as { posix?: PathModuleLike }).posix = scriptPath;

export function toPathModuleLike(
  input: Path.Path | PathModuleLike,
  posixFallback: PathModuleLike = scriptPath,
): PathModuleLike {
  if ('posix' in input && input.posix !== undefined && typeof input.delimiter === 'string') {
    return input as PathModuleLike;
  }
  const delimiter =
    'delimiter' in input && typeof input.delimiter === 'string' ? input.delimiter : input.sep === '\\' ? ';' : ':';
  const adapted: PathModuleLike = {
    ...input,
    delimiter,
  };
  if (!('posix' in input) || input.posix === undefined) {
    (adapted as { posix?: PathModuleLike }).posix = input.sep === '\\' ? posixFallback : adapted;
  }
  return adapted;
}

export const warn = (message: string) => Effect.logWarning(message);
