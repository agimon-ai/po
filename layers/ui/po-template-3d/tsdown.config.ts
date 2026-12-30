import { poExtension, queryAssetPlugin } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const preset = poExtension();
const configs = Array.isArray(preset) ? preset : [preset];

export default defineConfig(
  configs.map((config) => {
    if (!('webClient' in config.entry) || config.dts === false) return config;
    return {
      ...config,
      plugins: [...config.plugins, queryAssetPlugin()],
      dts: { ...config.dts, tsconfig: 'tsconfig.build.json' },
    };
  }),
);
