import type { PluginCycleError } from '../../dataTypes/effectErrors';

/** One admitted package as the install order sees it: the contracts it provides and injects at this level. */
export interface PluginInstallCandidate {
  readonly name: string;
  readonly provides: readonly string[];
  readonly injects: readonly string[];
}

/** A contract two or more packages of one install provide at the same level. */
export interface PluginDuplicateProvider {
  readonly contract: string;
  /** Sorted by package name. */
  readonly providers: readonly string[];
}

export interface PluginInstallOrderResult {
  /** Packages to mount, providers before the packages that inject them; ties by package name. */
  readonly order: readonly string[];
  /** Each cycle once, starting at its smallest package name and listed in injection order. */
  readonly cycles: readonly PluginCycleError[];
  /** Contracts with more than one provider; none of those providers is in `order`. */
  readonly duplicates: readonly PluginDuplicateProvider[];
  /** Why each refused provider is left out, by package name. */
  readonly refused: ReadonlyMap<string, string>;
}
