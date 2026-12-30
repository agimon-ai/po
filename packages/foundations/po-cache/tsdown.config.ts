import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({ packageDir: process.cwd() });
const configs = Array.isArray(routed) ? routed : [routed];
const output = {
  exports: false,
  format: { esm: {}, cjs: { dts: false as const } },
  platform: 'node' as const,
  sourcemap: true,
};

export default defineConfig(configs.map((config) => ({ ...config, ...output, exports: false })));
