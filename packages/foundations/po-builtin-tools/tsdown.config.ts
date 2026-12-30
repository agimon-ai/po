import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
  pluginId: 'builtin-tools',
});
if (!Array.isArray(routed)) throw new Error('Builtin tools require their browser extension bundle.');

export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
