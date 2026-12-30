import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
  entry: { cli: 'src/bin/cli.ts' },
});
if (!Array.isArray(routed)) throw new Error('style-system requires its web bundle.');

export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
