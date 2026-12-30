import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startAuthorBrowserLifecycle } from './_lib/authorBrowserLifecycle';

export default defineWebLifecycle(startAuthorBrowserLifecycle);
