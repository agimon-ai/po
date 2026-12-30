import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startBrowseRuntime } from '../_lib/browseActivityStore';

export default defineWebLifecycle(startBrowseRuntime);
