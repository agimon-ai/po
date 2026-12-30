import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
});
if (!Array.isArray(routed)) throw new Error('computer-use requires its web bundle.');

export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
