import { Effect, type Path } from 'effect';

import type { PathModuleLike } from './sessionPath';

const CHAR_FORWARD_SLASH = 47;
const CHAR_DOT = 46;

function normalizePosixString(value: string, allowAboveRoot: boolean): string {
  let result = '';
  let lastSegmentLength = 0;
  let lastSlash = -1;
  let dots = 0;
  let code = 0;
  for (let i = 0; i <= value.length; ++i) {
    if (i < value.length) code = value.charCodeAt(i);
    else if (code === CHAR_FORWARD_SLASH) break;
    else code = CHAR_FORWARD_SLASH;

    if (code === CHAR_FORWARD_SLASH) {
      if (lastSlash === i - 1 || dots === 1) {
        // No-op: collapse repeated slashes and '.' segments.
      } else if (dots === 2) {
        if (
          result.length < 2 ||
          lastSegmentLength !== 2 ||
          result.charCodeAt(result.length - 1) !== CHAR_DOT ||
          result.charCodeAt(result.length - 2) !== CHAR_DOT
        ) {
          if (result.length > 2) {
            const lastSlashIndex = result.lastIndexOf('/');
            if (lastSlashIndex === -1) {
              result = '';
              lastSegmentLength = 0;
            } else {
              result = result.slice(0, lastSlashIndex);
              lastSegmentLength = result.length - 1 - result.lastIndexOf('/');
            }
            lastSlash = i;
            dots = 0;
            continue;
          } else if (result.length !== 0) {
            result = '';
            lastSegmentLength = 0;
            lastSlash = i;
            dots = 0;
            continue;
          }
        }
        if (allowAboveRoot) {
          result += result.length > 0 ? '/..' : '..';
          lastSegmentLength = 2;
        }
      } else {
        if (result.length > 0) result += `/${value.slice(lastSlash + 1, i)}`;
        else result = value.slice(lastSlash + 1, i);
        lastSegmentLength = i - lastSlash - 1;
      }
      lastSlash = i;
      dots = 0;
    } else if (code === CHAR_DOT && dots !== -1) {
      ++dots;
    } else {
      dots = -1;
    }
  }
  return result;
}

const posixIsAbsolute = (path: string): boolean => path.length > 0 && path.charCodeAt(0) === CHAR_FORWARD_SLASH;

const posixNormalize = (path: string): string => {
  if (path.length === 0) return '.';
  const isAbsolute = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  const trailingSeparator = path.charCodeAt(path.length - 1) === CHAR_FORWARD_SLASH;
  let value = normalizePosixString(path, !isAbsolute);
  if (value.length === 0) {
    if (isAbsolute) return '/';
    return trailingSeparator ? './' : '.';
  }
  if (trailingSeparator) value += '/';
  return isAbsolute ? `/${value}` : value;
};

const posixJoin = (...paths: string[]): string => {
  let joined = '';
  for (const segment of paths) {
    if (segment.length > 0) joined = joined.length === 0 ? segment : `${joined}/${segment}`;
  }
  return joined.length === 0 ? '.' : posixNormalize(joined);
};

const posixResolve = (...paths: string[]): string => {
  let resolvedPath = '';
  let resolvedAbsolute = false;
  for (let i = paths.length - 1; i >= -1 && !resolvedAbsolute; i--) {
    let path: string | undefined;
    if (i >= 0) {
      path = paths[i];
    } else {
      // Script names live at a virtual root. createSessionPath supplies the admitted cwd.
      path = '/';
    }
    if (!path) continue;
    resolvedPath = `${path}/${resolvedPath}`;
    resolvedAbsolute = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  }
  resolvedPath = normalizePosixString(resolvedPath, !resolvedAbsolute);
  if (resolvedAbsolute) return resolvedPath.length > 0 ? `/${resolvedPath}` : '/';
  return resolvedPath.length > 0 ? resolvedPath : '.';
};

const posixRelative = (from: string, to: string): string => {
  if (from === to) return '';
  const resolvedFrom = posixResolve(from);
  const resolvedTo = posixResolve(to);
  if (resolvedFrom === resolvedTo) return '';
  const fromStart = 1;
  const fromEnd = resolvedFrom.length;
  const fromLen = fromEnd - fromStart;
  const toStart = 1;
  const toLen = resolvedTo.length - toStart;
  const length = fromLen < toLen ? fromLen : toLen;
  let lastCommonSep = -1;
  let i = 0;
  for (; i < length; i++) {
    const fromCode = resolvedFrom.charCodeAt(fromStart + i);
    if (fromCode !== resolvedTo.charCodeAt(toStart + i)) break;
    if (fromCode === CHAR_FORWARD_SLASH) lastCommonSep = i;
  }
  if (i === length) {
    if (toLen > length) {
      if (resolvedTo.charCodeAt(toStart + i) === CHAR_FORWARD_SLASH) return resolvedTo.slice(toStart + i + 1);
      if (i === 0) return resolvedTo.slice(toStart + i);
    } else if (fromLen > length) {
      if (resolvedFrom.charCodeAt(fromStart + i) === CHAR_FORWARD_SLASH) lastCommonSep = i;
      else if (i === 0) lastCommonSep = 0;
    }
  }
  let out = '';
  for (i = fromStart + lastCommonSep + 1; i <= fromEnd; ++i) {
    if (i === fromEnd || resolvedFrom.charCodeAt(i) === CHAR_FORWARD_SLASH) {
      out += out.length === 0 ? '..' : '/..';
    }
  }
  return `${out}${resolvedTo.slice(toStart + lastCommonSep)}`;
};

const posixDirname = (path: string): string => {
  if (path.length === 0) return '.';
  const hasRoot = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === CHAR_FORWARD_SLASH) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? '/' : '.';
  if (hasRoot && end === 1) return '//';
  return path.slice(0, end);
};

const posixBasename = (path: string, suffix?: string): string => {
  if (suffix !== undefined && suffix === path) return '';
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === CHAR_FORWARD_SLASH) end--;
  if (end === 0) return '';
  let start = end;
  while (start > 0 && path.charCodeAt(start - 1) !== CHAR_FORWARD_SLASH) start--;
  const base = path.slice(start, end);
  if (suffix !== undefined && suffix.length > 0 && base.endsWith(suffix) && base !== suffix) {
    return base.slice(0, base.length - suffix.length);
  }
  return base;
};

const posixExtname = (path: string): string => {
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  for (let i = path.length - 1; i >= 0; --i) {
    const code = path.charCodeAt(i);
    if (code === CHAR_FORWARD_SLASH) {
      if (!matchedSlash) {
        startPart = i + 1;
        break;
      }
      continue;
    }
    if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
    if (code === CHAR_DOT) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (
    startDot === -1 ||
    end === -1 ||
    preDotState === 0 ||
    (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)
  ) {
    return '';
  }
  return path.slice(startDot, end);
};

/** Portable POSIX fallback path module used when a caller does not inject the host path service. */
export const scriptPath: PathModuleLike = {
  resolve: posixResolve,
  relative: posixRelative,
  join: posixJoin,
  dirname: posixDirname,
  basename: posixBasename,
  extname: posixExtname,
  normalize: posixNormalize,
  isAbsolute: posixIsAbsolute,
  sep: '/',
  delimiter: ':',
};
(scriptPath as { posix?: PathModuleLike }).posix = scriptPath;

/** Adapt an Effect `Path.Path` or full `PathModuleLike` into the `PathModuleLike` contract. */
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
