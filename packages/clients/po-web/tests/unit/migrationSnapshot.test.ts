import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, test } from 'vitest';

import { pinMigration } from '../support/migrationSnapshot';

test('checkout migrations are bound to the admitted server and verified before deferred import', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-pin-')));
  try {
    const server = path.join(root, 'server.mjs');
    const migration = path.join(root, 'migration.mjs');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test-migration' }));
    fs.writeFileSync(server, 'export default {};');
    fs.writeFileSync(migration, 'export default [];');
    const entry = await pinMigration(root, server, 'migration.mjs');
    expect(entry.migrationSnapshot.serverUrl).toBe(pathToFileURL(server).href);
    await entry.migrationSnapshot.verify();
    fs.writeFileSync(migration, 'export default [1];');
    await expect(entry.loadMigrations()).rejects.toThrow('Executable graph integrity mismatch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
