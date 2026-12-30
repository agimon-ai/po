import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';

import { writePackageCatalog } from '../../../../scripts/po-package-catalog.mjs';
import { SUPPORTED_DESKTOP_TARGETS } from './desktopTarget.mjs';

const root = path.resolve(import.meta.dirname, '../../../..');
const outDir = path.resolve(import.meta.dirname, '../dist');
for (const target of SUPPORTED_DESKTOP_TARGETS) {
  writePackageCatalog({ root, outDir, target, file: target + '.json' });
}
const source = fs.readFileSync(new URL('./stageRuntime.ts', import.meta.url), 'utf8');
fs.writeFileSync(path.join(outDir, 'stageRuntime.mjs'), stripTypeScriptTypes(source));
