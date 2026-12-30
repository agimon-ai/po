import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** Strip-types does not resolve extensionless relative imports; this hook maps them to the `.ts` source. */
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

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
const source = (relative: string) => new URL(`../../src/services/${relative}/index.ts`, import.meta.url).href;

/**
 * One Po server in its own process: a real pool on the shared database file, with a simctl that only
 * pretends, so the test checks admission across processes and never touches Xcode.
 */
function poolScript(file: string, settings: { cap: number; maxDevices: number; holdMs: number; forever: boolean }) {
  return `${SOURCE_RESOLVER}
const {createTestPoDb,scopedNamespace} = await import('@agimon-ai/po-db/testing');
const {createDevicePool, resolvePoolConfig} = await import(${JSON.stringify(source('devicePool'))});
const {createPoolStore} = await import(${JSON.stringify(source('poolStore'))});
const db = await createTestPoDb(${JSON.stringify(file)});
const {default: [migration], models} = await import(${JSON.stringify(new URL('../../generated/migrations.ts', import.meta.url).href)});
await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
const store = createPoolStore(scopedNamespace(db.namespace(migration.prefix,migration)));
const none = async () => undefined;
const simctl = {
  deviceSet: '/fake', checkXcode: none, boot: none, shutdown: none, shutdownAll: none, erase: none, remove: none,
  uninstall: none, terminate: async () => true, resetPrivacy: none,
  listDevices: async () => (await store.listDevices()).map((row) => ({udid: row.udid, name: row.name,
    state: row.state === 'shutdown' ? 'Shutdown' : 'Booted', deviceTypeIdentifier: row.device_type, runtime: row.runtime, isAvailable: true})),
  listRuntimes: async () => [{identifier: 'ios', name: 'iOS 18.0', version: '18.0', platform: 'iOS', isAvailable: true,
    supportedDeviceTypes: [{identifier: 'iphone', name: 'iPhone', productFamily: 'iPhone'}]}],
  create: async () => crypto.randomUUID().toUpperCase(),
};
const probe = {platform: 'darwin', pid: process.pid, startedAt: none,
  isAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }};
const { Effect } = await import('effect'); const pool = createDevicePool({invocation:{runExit:Effect.runPromiseExit},store, simctl, probe, serverId: crypto.randomUUID(), pollMs: 20, janitorMs: 200,
  config: resolvePoolConfig({maxBooted: ${String(settings.cap)}, maxDevices: ${String(settings.maxDevices)}})});
await pool.start();
const owner = 'owner-' + process.pid;
const lease = await pool.acquire(owner, {waitMs: 30000});
const leases = (await db.connection.get('SELECT COUNT(*) AS n FROM '+migration.prefix+'_lease')).n;
console.log(JSON.stringify({udid: lease.udid, leases, booted: await store.bootedCount()}));
if (${String(settings.forever)}) { setInterval(() => undefined, 1000); await new Promise(() => undefined); }
await new Promise((resolve) => setTimeout(resolve, ${String(settings.holdMs)}));
await pool.release(owner);
await pool.dispose();
await db.close();`;
}

interface Report {
  udid: string;
  leases: number;
  booted: number;
}

function start(script: string): {
  child: ChildProcess;
  done: Promise<{ code: number | null; reports: Report[]; stderr: string }>;
} {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
    {
      cwd: packageDirectory,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (data: Buffer) => {
    stdout += data.toString();
  });
  child.stderr!.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  const done = new Promise<{ code: number | null; reports: Report[]; stderr: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) =>
      resolve({
        code,
        stderr,
        reports: stdout
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line) as Report),
      }),
    );
  });
  return { child, done };
}

let directory: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'po-ios-processes-'));
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(directory, { recursive: true, force: true });
});

describe('iOS pool across processes', () => {
  it('never holds more than maxBooted simulators while eight servers compete', async () => {
    const file = path.join(directory, 'po.sqlite');
    const runs = Array.from({ length: 8 }, () =>
      start(poolScript(file, { cap: 2, maxDevices: 8, holdMs: 150, forever: false })),
    );
    children.push(...runs.map((run) => run.child));
    const results = await Promise.all(runs.map((run) => run.done));
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0);
      expect(result.reports).toHaveLength(1);
      expect(result.reports[0]!.leases).toBeLessThanOrEqual(2);
      expect(result.reports[0]!.booted).toBeLessThanOrEqual(2);
    }
    expect(new Set(results.map((result) => result.reports[0]!.udid)).size).toBeLessThanOrEqual(2);
  }, 60_000);

  it('reclaims the device of a server killed while holding it', async () => {
    const file = path.join(directory, 'po.sqlite');
    const holder = start(poolScript(file, { cap: 1, maxDevices: 1, holdMs: 0, forever: true }));
    children.push(holder.child);
    const held = await new Promise<Report>((resolve) => {
      holder.child.stdout!.on('data', (data: Buffer) => {
        const line = data
          .toString()
          .split('\n')
          .find((entry) => entry.startsWith('{'));
        if (line) resolve(JSON.parse(line) as Report);
      });
    });
    holder.child.kill('SIGKILL');
    await holder.done;
    const next = start(poolScript(file, { cap: 1, maxDevices: 1, holdMs: 0, forever: false }));
    children.push(next.child);
    const result = await next.done;
    expect(result.code, result.stderr).toBe(0);
    expect(result.reports[0]!.udid).toBe(held.udid);
  }, 60_000);
});
