import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

const RUNNER = 'bin/unkernelRunner';
const built = poExtension({ packageDir: process.cwd(), entry: { [RUNNER]: 'src/bin/unkernelRunner.ts' } });
const configs = Array.isArray(built) ? built : [built];
const presetExports = configs.find((config) => typeof config.exports === 'object')?.exports;
// One shared object for both node configs (apiContracts and main): tsdown dedupes configs by this reference. The
// runner is a private subprocess entry, so it stays out of `exports` and no `bin` is generated.
const sharedExports = { ...(typeof presetExports === 'object' ? presetExports : {}), bin: false, exclude: [RUNNER] };

export default defineConfig(
  configs.map((config) => (typeof config.exports === 'object' ? { ...config, exports: sharedExports } : config)),
);
