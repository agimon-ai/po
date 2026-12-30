import { defineChannelFile } from '@agimon-ai/po-core/web';

import { gitChangesChannel } from '../_lib/gitChangesStore';

export default defineChannelFile(gitChangesChannel);
