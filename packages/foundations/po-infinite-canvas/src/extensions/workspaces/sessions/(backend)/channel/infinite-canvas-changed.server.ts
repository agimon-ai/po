import { defineChannel } from '@agimon-ai/po-core/pluginAbi';

import { createCanvasChangedChannel } from './_lib/canvasChangedChannel';

export default defineChannel(createCanvasChangedChannel());
