import type { PoServerScopeService, PoServiceContract } from '../../schemas/serverScope';

/** Follows a contract that lives in an optional package, loaded with a literal `import()` so bundlers see it. */
export interface FollowOptionalInput<TModule, TService> {
  readonly scope: Pick<PoServerScopeService, 'follow'>;
  /** The optional package; a module-not-found error naming it means "not installed". */
  readonly packageName: string;
  readonly load: () => Promise<TModule>;
  readonly contract: (module: TModule) => PoServiceContract<TService>;
  readonly attach: (value: TService) => (() => void) | void;
  /** Any load failure other than the package being absent. Defaults to the host notice fallback, console.warn. */
  readonly onError?: (error: Error) => void;
}
