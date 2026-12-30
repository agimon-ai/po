import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension({ packageDir: process.cwd(), pluginId: 'artifacts' });
if (!Array.isArray(routed)) throw new Error('Artifacts requires its client bundles.');
export default defineConfig(routed.map((config) => ({ ...config, exports: false })));
