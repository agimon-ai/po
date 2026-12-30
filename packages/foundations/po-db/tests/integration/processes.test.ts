import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTestPoDb } from '../../src/services/testPoDb';
import { bundle } from '../support/migrations';

/**
 * Child processes load the source through strip-types, which does not resolve
 * its extensionless relative imports; this hook maps them to the `.ts` file.
 */
const SOURCE_RESOLVER = `import {registerHooks} from 'node:module';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
registerHooks({resolve(specifier, context, next) {
  if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) {
    for (const suffix of ['.ts', '/index.ts']) {
      const candidate = new URL(specifier + suffix, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
  }
  return next(specifier, context);
}});`;

const prefix = sanitizePluginDbPrefix('race');
const PROCESSES = 4;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'po-db-processes-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function migrateInChild(file: string): Promise<{ code: number | null; stderr: string }> {
  const source = new URL('../../src/services/testPoDb/index.ts', import.meta.url).href;
  // Without IF NOT EXISTS, a second application of either version fails the child.
  const migrations = bundle(
    ['CREATE TABLE ' + prefix + '_log (version INTEGER NOT NULL) STRICT', 'INSERT INTO ' + prefix + '_log VALUES (1)'],
    ['CREATE TABLE ' + prefix + '_items (id TEXT) STRICT', 'INSERT INTO ' + prefix + '_log VALUES (2)'],
  );
  const script = `${SOURCE_RESOLVER}
const {createTestPoDb} = await import(${JSON.stringify(source)});
const db = await createTestPoDb(${JSON.stringify(file)});
await db.migrate('${prefix}', ${JSON.stringify(migrations)}, {ownerPackage:'race'});
await db.close();`;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stderr }));
  });
}

describe('po-db across processes', () => {
  it('applies each migration once when several processes migrate one file together', async () => {
    const file = path.join(directory, 'po.sqlite');
    const results = await Promise.all(Array.from({ length: PROCESSES }, () => migrateInChild(file)));
    for (const result of results) expect(result.code, result.stderr).toBe(0);

    const db = await createTestPoDb(file);
    expect(await db.database.all('SELECT version FROM ' + prefix + '_log ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    expect(await db.database.get('SELECT version FROM ' + prefix + '_migrations')).toEqual({ version: 2 });
    await db.close();
  }, 30_000);
});
