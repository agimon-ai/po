import { defineServiceContract } from './serverScope';

/** A document definition as a plugin registers it: only its kind matters to the registry. */
export type PoSessionDocDefinition = { readonly definition: { readonly kind: string } };

/** One registered document kind and the plugin package that owns it. */
export type PoSessionDocRegistration = { readonly kind: string; readonly ownerPackage: string };

/**
 * The session's registry of plugin document definitions. Each plugin registers the tokens it made with
 * `definePluginDoc`/`definePluginDocFamily`; a kind another plugin already owns is refused.
 */
export interface PoSessionDocsService {
  /** Register `docs` for `ownerPackage`. Re-registering a kind the same package owns is a no-op. All or nothing. */
  register(ownerPackage: string, docs: readonly PoSessionDocDefinition[]): void;
  /** The package that owns `kind`, if any. */
  owner(kind: string): string | undefined;
  /** Every registration, in registration order. */
  list(): readonly PoSessionDocRegistration[];
}

export const PO_SESSION_DOCS_SERVICE = 'po/session-docs';
export const PO_SESSION_DOCS_CONTRACT = defineServiceContract<PoSessionDocsService>()(PO_SESSION_DOCS_SERVICE, {
  scope: 'session',
  description: "Register a plugin's session document kinds; refuses a kind another plugin already owns.",
});
