// @scaffold-generated
import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';
export default defineConfig({
  entry: { '*': 'src/exports/**/*.ts' },
  format: { esm: {}, cjs: { dts: false } },
  dts: true,
  exports: false,
  unbundle: true,
  onSuccess: () => {
    writeContentProvenance(import.meta.dirname);
  },
  clean: true,
});
