import type { TreeManifest } from '../../types/treeManifest';

/**
 * Directories a working tree fills with output nobody wants listed as an edit.
 *
 * Two kinds live here. Most are the build and dependency trees every checkout
 * grows. The rest are where tooling, including this agent's own, writes while a
 * session runs: a telemetry log under `logs`, a test run's artifacts under
 * `test-results` and `playwright-report`, scratch space under `tmp`, and agent
 * state under `.pi`. A changed path under any of them is dropped by construction
 * rather than judged file by file, because recording it reports the session
 * watching itself.
 */
export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.cache',
  '.gradle',
  '.next',
  '.nuxt',
  '.nx',
  '.pi',
  '.pnpm-store',
  '.turbo',
  '.venv',
  '__pycache__',
  'build',
  'coverage',
  'dist',
  'logs',
  'node_modules',
  'out',
  'playwright-report',
  'target',
  'test-results',
  'tmp',
  'vendor',
  'venv',
]);

/**
 * How a file is summarised. Size and modification time are one stat away;
 * hashing every candidate would turn each comparison into a read of each file.
 */
export function fingerprintOf(size: number, modifiedMs: number): string {
  return `${size}:${modifiedMs}`;
}

/** The size half of a fingerprint, which only the adapter that wrote it can read. */
function sizeOf(fingerprint: string): string {
  const separator = fingerprint.indexOf(':');
  return separator === -1 ? fingerprint : fingerprint.slice(0, separator);
}

/** Every path added, removed, or modified between two manifests, sorted. */
export function changedBetween(before: TreeManifest, after: TreeManifest): string[] {
  const moved = new Set<string>();
  for (const [filePath, fingerprint] of after.entries) {
    if (before.entries.get(filePath) !== fingerprint) moved.add(filePath);
  }
  for (const filePath of before.entries.keys()) {
    if (!after.entries.has(filePath)) moved.add(filePath);
  }
  return [...moved].sort();
}

/** Whether two fingerprints disagree about size; false when either side is absent. */
export function sizesDiffer(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  return sizeOf(before) !== sizeOf(after);
}
