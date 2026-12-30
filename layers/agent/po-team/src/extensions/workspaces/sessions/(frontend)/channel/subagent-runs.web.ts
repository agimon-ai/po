import { defineChannelFile } from '@agimon-ai/po-core/web';

import { subagentRunsChannel } from '../_lib/subagentsStore';

/** The run graph the session's server plugin publishes. The filename is the frame type. */
export default defineChannelFile(subagentRunsChannel);
