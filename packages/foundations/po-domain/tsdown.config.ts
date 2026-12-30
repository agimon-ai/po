import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

import { workerEntries } from '../../../scripts/workerEntries.mjs';

// Keep the authored conditional exports instead of regenerating Node-only maps.
const routed = poExtension();
const configs = Array.isArray(routed) ? routed : [routed];
// Declaration bundling resolves directory imports to index.ts even for Worker builds.
// Point the tenant capability signatures at their explicit edge implementations.
const worker = workerEntries(undefined, configs[0]?.outDir);
export default defineConfig([
  ...configs.map((config) => ({ ...config, exports: false })),
  {
    ...worker,
    entry: {
      ...(worker.entry as Record<string, string>),
      apply: 'src/services/applyDomains/index.edge.ts',
      resources: 'src/worker/resources.ts',
      mcp: 'src/worker/mcp.ts',
    },
  },
]);
