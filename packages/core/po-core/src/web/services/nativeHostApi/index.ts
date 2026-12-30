/** Parsed strict major.minor.patch tuple for the native host API. */
export interface NativeHostApiVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Parsed bounded SemVer interval (`>=min` or `>=min <max`). */
export interface NativeHostApiRange {
  readonly raw: string;
  readonly min: NativeHostApiVersion;
  readonly max?: NativeHostApiVersion;
}

/** Directional compatibility outcome between the running native app and a plugin range. */
export type NativeHostApiCompatibility = 'compatible' | 'app-too-old' | 'plugin-too-old';

const SEMVER_PART = '(0|[1-9]\\d*)';
const VERSION_PATTERN = new RegExp(`^${SEMVER_PART}\\.${SEMVER_PART}\\.${SEMVER_PART}$`, 'u');
const RANGE_PATTERN = new RegExp(
  `^>=(${SEMVER_PART}\\.${SEMVER_PART}\\.${SEMVER_PART})(?: <(${SEMVER_PART}\\.${SEMVER_PART}\\.${SEMVER_PART}))?$`,
  'u',
);

/** Parses a strict `X.Y.Z` version string with non-negative safe integer components. */
export function parseNativeHostApiVersion(input: string): NativeHostApiVersion | undefined {
  const match = VERSION_PATTERN.exec(input);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  return { major, minor, patch };
}

/** Compares two native host API versions (-1, 0, or 1). */
export function compareNativeHostApiVersions(left: NativeHostApiVersion, right: NativeHostApiVersion): -1 | 0 | 1 {
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return 0;
}

/**
 * Parses and validates an author-declared `poNative.hostApiRange` string.
 * Grammar: `>=X.Y.Z` or `>=X.Y.Z <A.B.C` with a non-empty interval (`min < max`).
 */
export function parseNativeHostApiRange(input: string): NativeHostApiRange {
  const match = RANGE_PATTERN.exec(input);
  if (!match) {
    throw new Error(
      `Invalid native hostApiRange '${input}': expected '>=X.Y.Z' or '>=X.Y.Z <A.B.C' with non-negative integer versions.`,
    );
  }
  const min = parseNativeHostApiVersion(match[1]!);
  if (!min) throw new Error(`Invalid native hostApiRange '${input}': lower bound is out of range.`);
  const maxRaw = match[5];
  if (maxRaw === undefined) return { raw: input, min };
  const max = parseNativeHostApiVersion(maxRaw);
  if (!max) throw new Error(`Invalid native hostApiRange '${input}': upper bound is out of range.`);
  if (compareNativeHostApiVersions(min, max) >= 0) {
    throw new Error(`Invalid native hostApiRange '${input}': lower bound must be less than upper bound.`);
  }
  return { raw: input, min, max };
}

/** Evaluates whether a host API version satisfies a native plugin's declared range. */
export function checkNativeHostApiRange(
  hostVersion: string,
  range: string | NativeHostApiRange,
): NativeHostApiCompatibility {
  const host = parseNativeHostApiVersion(hostVersion);
  if (!host) throw new Error(`Invalid native host API version '${hostVersion}'.`);
  const parsed = typeof range === 'string' ? parseNativeHostApiRange(range) : range;
  if (compareNativeHostApiVersions(host, parsed.min) < 0) return 'app-too-old';
  if (parsed.max !== undefined && compareNativeHostApiVersions(host, parsed.max) >= 0) return 'plugin-too-old';
  return 'compatible';
}
