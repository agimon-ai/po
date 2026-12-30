import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { OBJECTIVE_PROFILE, OBJECTIVE_REGISTRY, type ObjectiveOwner } from '../objectives/type';
import type { ObjectiveAvailability } from './type';

export const OBJECTIVES_LATENT_SOURCE = '@agimon-ai/po-intelligence';

const UNAVAILABLE: Record<Exclude<ObjectiveAvailability, 'ready'>, string> = {
  child: 'Only the main agent of a trusted assistant session records progress. Return evidence to it instead.',
  'no-registry': 'This host does not track objectives. Ask the host owner to turn on po-intelligence.',
  'not-assistant': 'This session is not a trusted assistant. Ask the person to make it one before recording progress.',
  'no-objectives':
    'The applied profile has no objectives. Propose them with profileObjectives.set, then reapply the profile.',
};

/** Catalog-only offer: listing objectives here never binds the namespace or grants recording. */
export function objectiveLatentOffers(
  availability: ObjectiveAvailability,
  helpActive = false,
): readonly PoLatentOffer[] {
  return [
    {
      id: 'namespace:objectives',
      kind: 'namespace',
      label: 'objectives',
      description: "Read a trusted assistant's objectives and record progress backed by evidence.",
      source: OBJECTIVES_LATENT_SOURCE,
      // The namespace is bound for every trusted assistant, even before its profile has objectives.
      active: availability === 'ready' || availability === 'no-objectives',
      guide: availability === 'ready' ? 'codemode-how-to-objectives' : 'codemode-how-to-profile-objectives',
      ...(availability === 'ready' ? {} : { unavailableReason: UNAVAILABLE[availability] }),
      unlocks: ['objectives'],
    },
    {
      id: 'namespace:objectiveAdmin',
      kind: 'namespace',
      label: 'objectiveAdmin',
      description: 'Set up objectives and rules, and answer decisions that wait for the owner, while Help mode is on.',
      source: OBJECTIVES_LATENT_SOURCE,
      active: helpActive,
      guide: 'codemode-how-to-objective-admin',
      requestVia: 'modes.enable',
      activationHint: "modes.enable({ id: 'help', reason })",
      when: { state: { mode: 'help' }, attribution: { kind: 'mode', name: 'help' } },
      unlocks: ['objectiveAdmin'],
    },
    {
      id: 'namespace:intelligenceDoctor',
      kind: 'namespace',
      label: 'intelligenceDoctor',
      description: 'Inspect operational findings for this position and authorized reports in Help mode.',
      source: OBJECTIVES_LATENT_SOURCE,
      active: helpActive && availability !== 'child',
      guide: 'codemode-how-to-intelligence-doctor',
      requestVia: 'modes.enable',
      activationHint: "modes.enable({ id: 'help', reason })",
      when: { state: { mode: 'help' }, attribution: { kind: 'mode', name: 'help' } },
      unlocks: ['intelligenceDoctor'],
    },
  ];
}

export function objectiveAvailability(
  scope: Pick<PoServerScopeService, 'resolve'>,
  owner: ObjectiveOwner | undefined,
  agentSessionId: string | undefined,
): ObjectiveAvailability {
  if (!owner || owner.sessionId !== agentSessionId) return 'child';
  const registry = scope.resolve(OBJECTIVE_REGISTRY);
  if (!registry) return 'no-registry';
  if (!registry.active(owner)) return 'not-assistant';
  return scope.resolve(OBJECTIVE_PROFILE)?.readApplied?.()?.settings?.objectives?.length ? 'ready' : 'no-objectives';
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishObjectiveLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  availability: () => ObjectiveAvailability,
  helpActive: () => boolean = () => false,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(OBJECTIVES_LATENT_SOURCE, () => objectiveLatentOffers(availability(), helpActive())),
  );
}
