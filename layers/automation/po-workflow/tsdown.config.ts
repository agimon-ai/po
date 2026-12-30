import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
  pluginId: 'workflows',
});
if (!Array.isArray(routed)) throw new Error('workflow requires its web bundle.');

export default defineConfig(
  routed.map((config) => ({
    ...config,
    exports: false,
    ...(config.platform === 'node' ? { shims: true, deps: { ...config.deps, alwaysBundle: ['@rmux/sdk'] } } : {}),
  })),
);
