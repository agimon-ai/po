import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startBrowseRuntime } from '../_lib/browseActivityStore.native';

export default defineWebLifecycle(startBrowseRuntime);
