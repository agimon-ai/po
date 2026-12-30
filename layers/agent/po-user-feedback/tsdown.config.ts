import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig(poExtension({ packageDir: process.cwd(), pluginId: 'ask-user' }));
