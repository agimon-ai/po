import type { Effect } from 'effect';

/** Host-owned Effect runner bridged into template resolution. */
export type InputTemplateRunEffect = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

export type InputTemplatePart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'env' | 'secret'; readonly name: string };

/** Host-owned lookups only. Never expose this renderer as a secret-reading model tool. */
export interface InputTemplateOptions {
  readEnv(name: string): string | undefined;
  resolveSecret(name: string): Promise<string>;
  onResolved(value: string): void;
  readonly signal: AbortSignal;
  /** Admitted Effect runtime runner for secret lookup, abort racing, and Liquid rendering. */
  readonly runEffect?: InputTemplateRunEffect;
}
