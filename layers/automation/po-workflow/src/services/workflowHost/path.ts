const SEP = '/';

function normalizeSegments(parts: string[], allowAboveRoot: boolean): string[] {
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (result.length > 0 && result.at(-1) !== '..') result.pop();
      else if (allowAboveRoot) result.push('..');
    } else {
      result.push(part);
    }
  }
  return result;
}

export function isAbsolute(filePath: string): boolean {
  return filePath.startsWith(SEP);
}

export function normalize(filePath: string): string {
  if (filePath.length === 0) return '.';
  const absolute = isAbsolute(filePath);
  const trailingSlash = filePath.endsWith(SEP);
  const normalized = normalizeSegments(filePath.split(SEP), !absolute).join(SEP);
  if (!normalized && !absolute) return trailingSlash ? './' : '.';
  if (normalized && trailingSlash) return `${absolute ? SEP : ''}${normalized}${SEP}`;
  return `${absolute ? SEP : ''}${normalized}`;
}

export function join(...paths: string[]): string {
  const joined = paths.filter((segment) => segment.length > 0).join(SEP);
  return joined.length === 0 ? '.' : normalize(joined);
}

export function resolve(...paths: string[]): string {
  let resolvedPath = '';
  let resolvedAbsolute = false;
  for (let index = paths.length - 1; index >= 0 && !resolvedAbsolute; index -= 1) {
    const segment = paths[index];
    if (!segment) continue;
    resolvedPath = resolvedPath ? `${segment}${SEP}${resolvedPath}` : segment;
    resolvedAbsolute = isAbsolute(segment);
  }
  const normalized = normalizeSegments(resolvedPath.split(SEP), !resolvedAbsolute).join(SEP);
  return resolvedAbsolute ? `${SEP}${normalized}` : normalized || '.';
}

export function dirname(filePath: string): string {
  if (filePath.length === 0) return '.';
  let end = filePath.length;
  while (end > 1 && filePath.charCodeAt(end - 1) === 47) end -= 1;
  const slash = filePath.lastIndexOf(SEP, end - 1);
  if (slash === -1) return '.';
  if (slash === 0) return SEP;
  let dirEnd = slash;
  while (dirEnd > 1 && filePath.charCodeAt(dirEnd - 1) === 47) dirEnd -= 1;
  return filePath.slice(0, dirEnd);
}

export function basename(filePath: string, suffix?: string): string {
  let end = filePath.length;
  while (end > 0 && filePath.charCodeAt(end - 1) === 47) end -= 1;
  if (end === 0) return '';
  const start = filePath.lastIndexOf(SEP, end - 1) + 1;
  const base = filePath.slice(start, end);
  if (suffix && base.endsWith(suffix) && base.length >= suffix.length) {
    return base.slice(0, base.length - suffix.length);
  }
  return base;
}

export function extname(filePath: string): string {
  const base = basename(filePath);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot);
}

export function relative(from: string, to: string): string {
  const resolvedFrom = resolve(from);
  const resolvedTo = resolve(to);
  if (resolvedFrom === resolvedTo) return '';
  const fromParts = resolvedFrom === SEP ? [] : resolvedFrom.slice(1).split(SEP);
  const toParts = resolvedTo === SEP ? [] : resolvedTo.slice(1).split(SEP);
  let same = 0;
  const limit = Math.min(fromParts.length, toParts.length);
  while (same < limit && fromParts[same] === toParts[same]) same += 1;
  const up = fromParts.slice(same).map(() => '..');
  return [...up, ...toParts.slice(same)].join(SEP);
}

/** Portable POSIX path helpers; host roots inject native Path.Path where available. */
export const path = {
  sep: SEP,
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} as const;

export const posix = path;
