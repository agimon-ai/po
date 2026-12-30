import { defineRoot } from '@agimon-ai/po-core/pluginAbi';

import { createVideoTemplatesRoot } from './_lib/videoTemplatesRoot';

export default defineRoot(createVideoTemplatesRoot, { exclusive: false, id: '@agimon-ai/po-video-editor/host' });
