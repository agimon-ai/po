import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import type { Effect } from 'effect';

import type { SkillDiscoveryError } from '../dataTypes/skillDiscoveryErrors';
import type { ServerSkillInventory } from './skills';

/** Session registrations, tools, readers and selection state never enter the shared inventory. */
export interface SkillInventory {
  read(
    execution: PoHeadlessExecutionContext,
    discovery: DomainDiscovery,
    refresh: boolean,
    onCoalesced?: () => void,
  ): Effect.Effect<ServerSkillInventory, SkillDiscoveryError>;
}
