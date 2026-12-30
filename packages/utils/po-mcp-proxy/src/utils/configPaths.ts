import type { ConfigSource } from '../services/ConfigFetcherService';

/**
 * Commander collector for a repeatable `--config` flag.
 *
 * Commander hands the previous value back on each occurrence, so accumulating here
 * turns `--config a --config b` into an ordered list while a single `--config a`
 * still yields a one-entry list.
 * @param value - The path from the current occurrence
 * @param previous - Paths collected from earlier occurrences
 * @returns Ordered list of config paths
 */
export function collectConfigPath(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Normalize CLI/library config path input into an ordered path list.
 * @param input - A single path, an ordered list, or nothing
 * @returns Ordered paths, empty when nothing was supplied
 */
export function toConfigPaths(input: string | string[] | undefined): string[] {
  if (!input) return [];
  return Array.isArray(input) ? input : [input];
}

/**
 * Convert ordered config paths into layered config sources.
 *
 * Every path given explicitly on the command line is required: a typo should fail
 * loudly rather than silently resolve to a smaller server set.
 * @param paths - Ordered config file paths
 * @returns Config sources in the same order
 */
export function toConfigSources(paths: string[]): ConfigSource[] {
  return paths.map((path) => ({ path }));
}
