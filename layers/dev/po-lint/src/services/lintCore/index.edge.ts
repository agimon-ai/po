import type { LintCore, LintCoreOptions } from './type';

export { MAX_FILES } from './limits';

/** The local rule engine loads executable Node plugins. Never return an unchecked result on edge. */
export function createLintCore(_options: LintCoreOptions): LintCore {
  throw new Error('po-lint is unsupported on this host. Use a Node Po server.');
}
