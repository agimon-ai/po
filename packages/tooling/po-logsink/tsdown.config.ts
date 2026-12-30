import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig({
  hooks: { 'build:done': () => writeContentProvenance(import.meta.dirname) },
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    'telemetry/core': 'src/telemetry/core.ts',
    'telemetry/metrics': 'src/telemetry/metrics.ts',
    'telemetry/node': 'src/telemetry/node.ts',
    'extensions/pi': 'src/extensions/pi.ts',
    'api/metricsWorker': 'src/api/metricsWorker.ts',
    'api/queryWorker': 'src/api/queryWorker.ts',
    queryContracts: 'src/api/queryContracts.ts',
  },
  // effect ships ESM only; bundle it into CJS so Node 20 require() consumers keep working.
  format: { esm: {}, cjs: { noExternal: [/^effect(?:\/|$)/u] } },
  clean: true,
  shims: true,
  dts: true,
  exports: { exclude: ['api/metricsWorker', 'api/queryWorker'] },
  sourcemap: true,
  minify: true,
});
