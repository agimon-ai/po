import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
  pluginId: 'task',
});
if (!Array.isArray(routed)) throw new Error('Task requires its session web bundle.');
export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
