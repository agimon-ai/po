import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

// Shrink-only: a file may leave this list, never join it. Remove an entry once the file stops importing Pi.
const ALLOWED = [
  'src/pi/extensionRunnerHost.ts',
  'src/services/chatgptLogin/index.ts',
  'src/services/modelGatewayContainer/index.ts',
  'src/services/nativeChildTools/index.ts',
  'src/services/nodeModelDependencies/index.ts',
  'src/services/nodeModelDependencies/type.ts',
  'src/services/piSummary/index.ts',
  'src/services/piSummary/type.ts',
  'src/services/providerImages/index.ts',
];
const PI_RUNTIME = /['"]@earendil-works\/(?:pi-coding-agent|pi-agent-core)(?:\/[^'"]*)?['"]/u;
const packageDirectory = path.resolve(import.meta.dirname, '../..');

it('keeps pi-coding-agent and pi-agent-core imports inside a shrinking allowlist', async () => {
  const entries = await readdir(path.join(packageDirectory, 'src'), { withFileTypes: true, recursive: true });
  const importers: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.[cm]?tsx?$/u.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (PI_RUNTIME.test(await readFile(file, 'utf8')))
      importers.push(path.relative(packageDirectory, file).split(path.sep).join('/'));
  }
  expect(importers.sort()).toEqual(ALLOWED);
});
