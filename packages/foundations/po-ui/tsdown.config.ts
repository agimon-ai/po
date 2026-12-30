import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({ packageDir: process.cwd() });

export default defineConfig(
  (Array.isArray(routed) ? routed : [routed]).map((config) => ({ ...config, exports: false })),
);
