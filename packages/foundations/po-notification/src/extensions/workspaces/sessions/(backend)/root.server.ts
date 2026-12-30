import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { buildNotificationRoot } from './_lib/notificationRoot';

export default defineRoot(buildNotificationRoot, {
  id: '@agimon-ai/po-notification/session',
  exclusive: false,
  inject: [PoHeadlessHost, PO_FS_CONTRACT],
});
