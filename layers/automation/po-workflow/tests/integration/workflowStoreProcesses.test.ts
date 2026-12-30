import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SOURCE_RESOLVER } from '../helpers/sourceResolver';

const PROCESSES = 4;
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'workflow-store-processes-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** Admits one run with its own key under a shared limit of one, the way two Po processes share `po.sqlite`. */
function admitInChild(file: string, runKey: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const source = new URL('../helpers/workflowDatabase.ts', import.meta.url).href;
  const script = `${SOURCE_RESOLVER}
const {openNodeSqliteDatabase} = await import('@agimon-ai/po-host-node');
const {createPoDb} = await import('@agimon-ai/po-db');
const {openWorkflowStore} = await import(${JSON.stringify(source)});
const db = createPoDb({database: await openNodeSqliteDatabase(${JSON.stringify(file)})});
const store = await openWorkflowStore({db});
const result = await store.admitRun({authorityId: 'host', workspaceId: 'default', runKey: ${JSON.stringify(runKey)},
  launcherSessionId: 'launcher', attemptId: ${JSON.stringify(runKey)}, requestHash: 'h', ownerSessionId: 'owner',
  configuration: {}, maxActive: 1});
process.stdout.write(result.status);
await db.close();`;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data: Buffer) => {
    stdout += data.toString();
  });
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('workflow store across processes', () => {
  it('admits one run when several processes race for a capacity of one', async () => {
    const file = path.join(directory, 'po.sqlite');
    const results = await Promise.all(
      Array.from({ length: PROCESSES }, (_, index) => admitInChild(file, `run-${index}`)),
    );
    for (const result of results) expect(result.code, result.stderr).toBe(0);

    expect(results.map((result) => result.stdout).sort()).toEqual(['admitted', 'rejected', 'rejected', 'rejected']);
  }, 30_000);
});
