import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { iosFrameMethod } from '../../../../../schemas/iosUiMethods';
import iosSessionRoot from '../root.server';

export default defineMethod(
  Effect.map(iosSessionRoot.tag, (root) =>
    defineServerMethod(iosFrameMethod, ({ leaseId, since }, caller) => root.ui.frame(leaseId, since, caller.signal)),
  ),
);
