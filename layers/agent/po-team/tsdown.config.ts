import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

// Preserve the cockpit's subagents identity.
const routed = poExtension({
  packageDir: process.cwd(),
  pluginId: 'subagents',
});
if (!Array.isArray(routed)) throw new Error('Team requires its session web bundle.');
export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
