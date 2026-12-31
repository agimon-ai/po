import { createRequire } from 'node:module';

import { vi } from 'vitest';

// Radix and React DOM detect browser support once at import time. Release this
// temporary window after imports so static renders and per-test DOMs stay isolated.
const { JSDOM } = createRequire(new URL('../../packages/clients/po-web/package.json', import.meta.url))('jsdom');
const { window } = new JSDOM('');
vi.stubGlobal('window', window);
vi.stubGlobal('document', window.document);

export function releaseImportDom() {
  vi.unstubAllGlobals();
  window.close();
}
