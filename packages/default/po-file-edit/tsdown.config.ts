import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({ packageDir: process.cwd(), pluginId: 'files' });
if (!Array.isArray(routed)) throw new Error('Files requires its session web bundle.');
export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
