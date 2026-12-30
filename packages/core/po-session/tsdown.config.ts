// @scaffold-generated
import fs from 'node:fs';

import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

import { workerEntries } from '../../../scripts/workerEntries.mjs';

const runtimeEntries: Record<string, string> = JSON.parse(
  fs.readFileSync(new URL('./runtimeEntries.json', import.meta.url), 'utf8'),
);

export default defineConfig([
  {
    entry: runtimeEntries,
    format: { esm: {}, cjs: { dts: false } },
    dts: true,
    exports: false,
    unbundle: true,
    onSuccess: () => {
      writeContentProvenance(import.meta.dirname);
    },
    clean: true,
  },
  workerEntries(),
]);
