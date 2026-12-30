// @scaffold-generated
import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

import { workerEntries } from '../../../scripts/workerEntries.mjs';

// Keep the authored conditional exports instead of regenerating Node-only maps.
const routed = poExtension();
const configs = Array.isArray(routed) ? routed : [routed];
export default defineConfig([
  ...configs.map((config) => ({ ...config, exports: false })),
  workerEntries('src/services/edgeBrowsePlugin/server.ts', configs[0]?.outDir),
]);
