import { cwd } from 'node:process';

import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig(
  poExtension({
    packageDir: cwd(),
    pluginId: 'subagents',
    target: 'mcp',
  }),
);
