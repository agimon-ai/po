import { defineConfig } from 'tsdown';

import { buildComposition, edgeInputOptions } from './edgeBuild.ts';

const composition = await buildComposition(process.env.PO_PLUGIN_SELECTION);
const edge = edgeInputOptions(composition.webPackages);

export default defineConfig({
  entry: { worker: 'src/bin/worker.ts' },
  outDir: 'dist',
  format: 'esm',
  platform: 'neutral',
  dts: false,
  clean: true,
  ...edge,
  plugins: [
    ...edge.plugins,
    {
      name: 'po-worker-composition',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'worker-composition.json', source: JSON.stringify(composition) });
      },
    },
  ],
});
