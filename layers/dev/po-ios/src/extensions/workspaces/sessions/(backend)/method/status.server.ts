import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { iosStatusMethod } from '../../../../../schemas/iosUiMethods';
import iosSessionRoot from '../root.server';

export default defineMethod(
  Effect.map(iosSessionRoot.tag, (root) =>
    defineServerMethod(iosStatusMethod, (_, caller) => root.ui.read(caller.signal)),
  ),
);
