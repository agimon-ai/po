import { defineChannelFile } from '@agimon-ai/po-core/web';

import { subagentCatalogChannel } from '../_lib/catalogStore';

/** The agent catalog the session's server plugin publishes. The filename is the frame type. */
export default defineChannelFile(subagentCatalogChannel);
