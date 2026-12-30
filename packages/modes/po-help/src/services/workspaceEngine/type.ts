import type { BrainServicesSnapshot, BrainSlotsSnapshot } from '@agimon-ai/po-core/serverPlugin';

export interface BrainIndex {
  slots(
    snapshot: Pick<BrainServicesSnapshot, 'scope' | 'scopes' | 'packages' | 'clientPackages' | 'diagnostics'>,
  ): BrainSlotsSnapshot;
}
