import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { RemoteBrowserStatusService } from '../types/remoteBrowser';

export const PO_BROWSE_REMOTE_SERVICE = 'po/browse-remote';

/** Bound by a host that runs the browser for its account. The Browser settings page reads it; others bind nothing. */
export const PO_BROWSE_REMOTE_CONTRACT = defineServiceContract<RemoteBrowserStatusService>(PO_BROWSE_REMOTE_SERVICE, {
  scope: 'host',
  description: "Reports the account's remote browser use: today's seconds, open browsers and their limits.",
});
