import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig(poExtension({ packageDir: '.', pluginId: 'task', target: 'mcp' }));
