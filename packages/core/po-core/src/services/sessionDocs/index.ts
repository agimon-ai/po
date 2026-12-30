import { SessionDocKindCollisionError } from '../../dataTypes/sessionDocErrors';
import type { PoSessionDocDefinition, PoSessionDocRegistration, PoSessionDocsService } from '../../schemas/sessionDocs';
/** A fresh per-session registry for `PO_SESSION_DOCS_CONTRACT`. */
export function createSessionDocRegistry(): PoSessionDocsService {
  const owners = new Map<string, string>();
  return {
    register(ownerPackage: string, docs: readonly PoSessionDocDefinition[]): void {
      const kinds = docs.map((doc) => doc.definition.kind);
      // Check every kind first so a refused call registers nothing.
      for (const kind of kinds) {
        const owner = owners.get(kind);
        if (owner !== undefined && owner !== ownerPackage) {
          throw new SessionDocKindCollisionError({
            message: `Document kind "${kind}" is owned by ${owner}; ${ownerPackage} cannot register it`,
            kind,
            ownerPackage: owner,
            claimedBy: ownerPackage,
          });
        }
      }
      for (const kind of kinds) owners.set(kind, ownerPackage);
    },
    owner: (kind) => owners.get(kind),
    list: (): readonly PoSessionDocRegistration[] =>
      [...owners].map(([kind, ownerPackage]) => ({ kind, ownerPackage })),
  };
}
