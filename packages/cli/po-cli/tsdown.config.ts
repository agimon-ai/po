import { generateExtension } from '@agimon-ai/po-build';
import { poHostPlugin } from '@agimon-ai/po-build/rolldown';
import { defineConfig } from 'tsdown';

// Generate the model route, but retain the CLI's hand-written server plugin.
generateExtension({ packageDir: import.meta.dirname, target: 'server' });

export default defineConfig({
  entry: {
    '*': 'src/exports/**/*.ts',
    'bin/cli': 'src/bin/cli.ts',
    'bin/poRunner': 'src/bin/poRunner.ts',
    'extensions/migrations.sqlite': 'generated/migrations.sqlite.ts',
    'extensions/migrations.postgres': 'generated/migrations.postgres.ts',
    'extensions/models.sqlite': 'generated/models.sqlite.ts',
    'extensions/models.postgres': 'generated/models.postgres.ts',
    'extensions/server': 'src/extensions/server.ts',
    'bin/serve': 'src/bin/serve.ts',
    'builders/cli/extensionAssembler/index': 'src/builders/cli/extensionAssembler/index.ts',
  },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {}, cjs: { dts: false } },
  platform: 'node',
  sourcemap: true,
  unbundle: true,
  plugins: [poHostPlugin({ target: 'node' })],
});
