// @scaffold-generated
import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';
export default defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    apiContracts: 'src/exports/apiContracts.ts',
    'extensions/server': 'src/extensions/server.ts',
  },
  format: { esm: {}, cjs: { dts: false } },
  dts: true,
  exports: false,
  unbundle: true,
  onSuccess: () => {
    writeContentProvenance(import.meta.dirname);
  },
  clean: true,
});
