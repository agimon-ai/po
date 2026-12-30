import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Effect, type Path } from 'effect';

import { planIo, runPlan } from '../planEffects';
import type { PlanTempPathOptions } from './type';

const TEMPORARY_PREFIX = 'temporary:';
const OBSERVED_PLACEHOLDER_PREFIX = '[operation:';
/** Pi normalizes these Unicode space characters to ASCII spaces before file access; reject to avoid parser differentials. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/u;
const FILE_URL_SCHEME = /^file:\/\//iu;
const MENTION_PREFIX = /^@[^/]*:/u;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;

function escapesRoot(path: Path.Path, relative: string): boolean {
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

const resolveCanonicalTempRoot = Effect.fnUntraced(function* (options: PlanTempPathOptions) {
  const { path } = options;
  if (options.fileSystem === undefined) return undefined;
  if (typeof options.tempDir !== 'string' || !path.isAbsolute(options.tempDir)) return undefined;
  const tempDir = options.tempDir;
  const resolved = yield* planIo(() => options.fileSystem!.canonicalPath(tempDir, BACKGROUND_CONTEXT));
  if (!resolved.ok) return undefined;
  const info = yield* planIo(() => options.fileSystem!.fileInfo(resolved.value, BACKGROUND_CONTEXT));
  if (!info.ok || info.value.kind !== 'directory') return undefined;
  return resolved.value;
});

/**
 * Decide whether `rawPath` resolves strictly inside the session temporary folder without crossing any live or dangling
 * symlink and without triggering Pi path parser differentials (`@`, `~`, `file://`, Unicode spaces, NUL).
 *
 * Fails closed when `cwd`, `tempDir`, or `fileSystem` is unavailable or non-canonical.
 */
export const isAllowedTempPathEffect = Effect.fnUntraced(function* (rawPath: unknown, options: PlanTempPathOptions) {
  const { path } = options;
  if (options.fileSystem === undefined) return false;
  if (typeof options.cwd !== 'string' || !path.isAbsolute(options.cwd)) return false;
  if (typeof options.tempDir !== 'string' || !path.isAbsolute(options.tempDir)) return false;
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false;
  if (
    rawPath.startsWith(OBSERVED_PLACEHOLDER_PREFIX) ||
    rawPath.includes('\0') ||
    rawPath.startsWith('@') ||
    rawPath.startsWith('~') ||
    FILE_URL_SCHEME.test(rawPath) ||
    UNICODE_SPACES.test(rawPath)
  ) {
    return false;
  }

  const canonicalTemp = yield* resolveCanonicalTempRoot(options);
  if (canonicalTemp === undefined) return false;

  const lexical = path.resolve(options.cwd, rawPath);
  const lexicalTemp = path.resolve(options.tempDir);
  let relative = path.relative(canonicalTemp, lexical);
  if (escapesRoot(path, relative)) {
    if (lexicalTemp === canonicalTemp) return false;
    const aliasRelative = path.relative(lexicalTemp, lexical);
    if (escapesRoot(path, aliasRelative)) return false;
    relative = aliasRelative;
  }
  if (relative === '') return options.allowRoot === true;

  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.length === 0) return false;

  let current = canonicalTemp;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]!);
    const info = yield* planIo(() => options.fileSystem!.fileInfo(current, BACKGROUND_CONTEXT));
    if (!info.ok) {
      if (info.error.code === 'not_found') return true;
      return false;
    }
    if (info.value.kind === 'symlink') return false;
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && info.value.kind !== 'directory') return false;
    const canonicalCurrent = yield* planIo(() => options.fileSystem!.canonicalPath(current, BACKGROUND_CONTEXT));
    if (!canonicalCurrent.ok || canonicalCurrent.value !== current) return false;
  }
  return true;
});

/**
 * Decide whether `rawPath` is a valid `temporary:<relative><suffix>` canvas or export path whose target stays inside
 * the canonical session temporary folder without traversing any live or dangling symlink.
 */
export const isAllowedTemporaryCanvasPathEffect = Effect.fnUntraced(function* (
  rawPath: unknown,
  suffix: '.canvas.json' | '.png',
  options: PlanTempPathOptions,
) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith(TEMPORARY_PREFIX)) return false;
  const relative = rawPath.slice(TEMPORARY_PREFIX.length);
  if (
    relative.length === 0 ||
    relative.includes('\0') ||
    relative.includes('\\') ||
    relative.startsWith('/') ||
    MENTION_PREFIX.test(relative) ||
    URI_SCHEME.test(relative)
  ) {
    return false;
  }
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  const baseName = segments.at(-1)!;
  if (!baseName.endsWith(suffix) || baseName.length === suffix.length) return false;

  const canonicalTemp = yield* resolveCanonicalTempRoot(options);
  if (canonicalTemp === undefined) return false;
  return yield* isAllowedTempPathEffect(options.path.join(canonicalTemp, ...segments), {
    ...options,
    cwd: canonicalTemp,
    tempDir: canonicalTemp,
    allowRoot: false,
  });
});
export function isAllowedTempPath(...args: Parameters<typeof isAllowedTempPathEffect>) {
  return runPlan(isAllowedTempPathEffect(...args));
}
export function isAllowedTemporaryCanvasPath(...args: Parameters<typeof isAllowedTemporaryCanvasPathEffect>) {
  return runPlan(isAllowedTemporaryCanvasPathEffect(...args));
}
