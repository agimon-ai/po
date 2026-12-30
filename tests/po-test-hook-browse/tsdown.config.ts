import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const routed = poExtension();
if (Array.isArray(routed)) throw new Error('The hook smoke test needs only a server bundle.');
// tsdown collapses a single entry to `.`; the host resolves `./extensions/server`.
export default defineConfig({ ...routed, exports: false });
