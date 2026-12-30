import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { serverPlugin } from '../generated/server';

describe('native package ownership', () => {
  it('publishes a server plugin without a Po-owned Pi activation route', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    expect(manifest.pi).toBeUndefined();
    expect(manifest.exports['./extensions/pi']).toBeUndefined();
    expect(manifest.poServer).toBeDefined();
    expect(serverPlugin).toBeDefined();
  });
});
