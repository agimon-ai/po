import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoServerBundleEntry } from '../schemas/serverBundle';
import { projectServiceBindingMetadata, type PoServiceBindingMetadata } from '../schemas/serverScope';
import { staticDbOwners, trustedStorageOwners } from './serverScopeAccess';

/** Authority belongs to this host scope and the exact pair it supplied, never to declaration fields. */
export class StaticParticipants {
  readonly #roots = new WeakMap<PoServerBundleEntry, PoEffectServerPlugin>();

  admit(declaration: PoServerBundleEntry, plugin: PoEffectServerPlugin): void {
    if (declaration.packageName !== plugin.name || 'url' in declaration)
      throw new Error('Expected a matching static participant.');
    this.#roots.set(declaration, plugin);
  }

  trusted(declaration: PoServerBundleEntry, plugin: PoEffectServerPlugin): boolean {
    return declaration.packageName === plugin.name && this.#roots.get(declaration) === plugin;
  }
}

const providers = new Map([
  ['po/latent-catalog', '@agimon-ai/po-help'],
  ['po/space', '@agimon-ai/po-space'],
  ['po/codemode', '@agimon-ai/po-codemode'],
  ['po/mode-catalog', '@agimon-ai/po-mode'],
]);
const authenticatedParticipantProvenance = new WeakMap<
  PoServiceBindingMetadata,
  { readonly name: string; readonly generation: symbol }
>();
/** Only called by the generation loader after source verification or direct host admission. */
export function authenticateBindingMetadata(metadata: PoServiceBindingMetadata, name: string): void {
  if (
    metadata.owner.packageName === name &&
    metadata.owner.kind === 'package' &&
    [...providers.values()].includes(name)
  )
    authenticatedParticipantProvenance.set(metadata, Object.freeze({ name, generation: Symbol(name) }));
}
export function participantGrantAllowed(metadata: PoServiceBindingMetadata): boolean {
  const grant = authenticatedParticipantProvenance.get(metadata);
  return grant !== undefined && metadata.owner.packageName === grant.name;
}
export function checkParticipantProvider(contract: string, metadata: PoServiceBindingMetadata): boolean {
  if (metadata.owner.kind === 'host') return contract === 'po/host-services' || contract === 'po/context-contributions';
  return participantGrantAllowed(metadata) && providers.get(contract) === metadata.owner.packageName;
}
export function projectAuthenticatedBindingMetadata(metadata: PoServiceBindingMetadata): PoServiceBindingMetadata {
  const copy = projectServiceBindingMetadata(metadata);
  const grant = authenticatedParticipantProvenance.get(metadata);
  if (grant && copy.owner.packageName === grant.name) authenticatedParticipantProvenance.set(copy, grant);
  if (trustedStorageOwners.has(metadata)) trustedStorageOwners.add(copy);
  if (staticDbOwners.has(metadata)) staticDbOwners.add(copy);
  Object.freeze(copy.owner);
  for (const contract of copy.contracts) Object.freeze(contract);
  Object.freeze(copy.contracts);
  return Object.freeze(copy);
}
