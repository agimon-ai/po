import type { PoExtensionContext } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { PoConfigContributionHandle, PoConfigContributionOptions } from './configSurface';
import type { PoFooterContributionDefinition, PoFooterContributionHandle } from './footer';
import type { PoLeaderActionHandlerOptions, PoLeaderContributionHandle, LeaderContribution } from './leader';

/** The application-scoped UI aggregation service owned by po-ui. */
export const PO_UI_HUB_SERVICE = 'po/ui-hub';

/** Direct, process-local aggregation for optional UI contributions. */
export interface PoUiHubService {
  registerLeader(contribution: LeaderContribution): PoLeaderContributionHandle;
  registerLeaderActions<ExtensionContext extends PoExtensionContext = PoExtensionContext>(
    options: PoLeaderActionHandlerOptions<ExtensionContext>,
  ): () => void;
  registerFooter(definition: PoFooterContributionDefinition): PoFooterContributionHandle;
  registerConfig<ExtensionContext extends PoExtensionContext = PoExtensionContext>(
    options: PoConfigContributionOptions<ExtensionContext>,
  ): PoConfigContributionHandle;
}

// No provider binds po/ui-hub yet; session scope inferred from po-autocompact, a session plugin that requires it.
export const PO_UI_HUB_CONTRACT = defineServiceContract<PoUiHubService>()(PO_UI_HUB_SERVICE, {
  scope: 'session',
  description: 'Register leader actions and configuration panels on the person-facing UI hub.',
});
