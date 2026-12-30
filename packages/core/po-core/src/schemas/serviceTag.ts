import type { PoApiScope, PoServiceTag, PoServiceTagMetadata } from '@agimon-ai/po-contract/serverContract';
import { Context } from 'effect';

export type { PoServiceIdentity, PoServiceTag, PoServiceTagMetadata } from '@agimon-ai/po-contract/serverContract';

/** The widest tag, for registries that hold every contract. */
export type AnyPoServiceTag = Context.Key<unknown, unknown> & { readonly po: PoServiceTagMetadata };

/** The service value a tag resolves to. */
export type PoServiceShape<TTag> = TTag extends PoServiceTag<string, infer TShape, PoApiScope> ? TShape : never;

/** The requirement a tag adds to an Effect's `R`. */
export type PoServiceRequirement<TTag> = TTag extends Context.Key<infer TIdentifier, unknown> ? TIdentifier : never;

export interface PoServiceTagOptions<TId extends string, TScope extends PoApiScope> {
  readonly id: TId;
  readonly scope: TScope;
  readonly description: string;
  readonly policyClass?: string;
}

export function isPoServiceTag(value: unknown): value is AnyPoServiceTag {
  return Context.isKey(value) && typeof (value as { po?: { id?: unknown } }).po?.id === 'string';
}
