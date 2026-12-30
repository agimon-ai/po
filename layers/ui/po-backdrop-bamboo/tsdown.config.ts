import { poExtension, queryAssetPlugin } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const preset = poExtension();
const configs = Array.isArray(preset) ? preset : [preset];

// po-build runs its `?url` asset plugin only on its browser config. The typed webClient entry
// bundles the same browser source, painting included, so it needs the plugin too.
export default defineConfig(
  configs.map((config) => {
    if (!('webClient' in config.entry) || config.dts === false) return config;
    return {
      ...config,
      entry: { ...config.entry, inkGeometry: 'src/extensions/(frontend)/fill/_lib/inkGeometry.ts' },
      plugins: [queryAssetPlugin()],
      dts: { ...config.dts, tsconfig: 'tsconfig.build.json' },
    };
  }),
);
