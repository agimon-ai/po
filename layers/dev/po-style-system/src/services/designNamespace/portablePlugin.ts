import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineEffectServerPlugin, defineRoot, gateRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { mountPortableDesign } from './portable';

const session = defineRoot(mountPortableDesign, {
  exclusive: true,
  id: '@agimon-ai/po-style-system/session',
  inject: [PO_FS_CONTRACT, PoHeadlessHost],
});

export const serverPlugin = defineEffectServerPlugin({
  name: '@agimon-ai/po-style-system',
  session: {
    roots: [gateRoot<never, 'session'>()(session)],
    contributions: {},
  },
});
