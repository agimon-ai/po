import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({
  packageDir: process.cwd(),
  entry: {
    'bin/cli': 'src/bin/cli.ts',
    'bin/logSink': 'src/bin/logSink.ts',
    'bin/runnerHost': 'src/bin/runnerHost.ts',
    'services/lifeline/client': 'src/services/lifeline/client/index.ts',
    'services/runnerSupervisor/index': 'src/services/runnerSupervisor/index.ts',
  },
});
if (!Array.isArray(routed)) throw new Error('Runner requires its web bundle.');

const configs = Array.isArray(routed) ? routed : [routed];

export default defineConfig(
  configs.map((config) =>
    'extensions/server' in config.entry
      ? {
          ...config,
          exports: {
            ...('exports' in config && typeof config.exports === 'object' ? config.exports : {}),
            bin: false,
            exclude: ['services/lifeline/client', 'services/runnerSupervisor/index'],
          },
        }
      : { ...config, exports: false },
  ),
);
