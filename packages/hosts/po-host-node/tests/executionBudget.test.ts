import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createExecutionBudget, createServerExecutionBudget } from '../src/services/executionBudget';

it('admits queued jobs on recovery without releasing a running lease or exceeding the configured cap', async () => {
  let heavyJobs = 1;
  const budget = createExecutionBudget(3, ':memory:', [], () => ({ heavyJobs, runnerWorkerBudget: 8 }));
  const first = await budget.acquire();
  try {
    const waiting = budget.acquire();
    expect(budget.getSnapshot().queued).toBe(1);
    heavyJobs = 6;
    const second = await waiting;
    expect(budget.getWorkerLimit?.()).toBe(8);
    expect(budget.getSnapshot().limit).toBe(3);
    heavyJobs = 1;
    expect(budget.getSnapshot()).toMatchObject({ running: 2, limit: 1 });
    second();
  } finally {
    first();
    budget.close();
  }
});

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

let directory: string;
const budgets: Array<ReturnType<typeof createExecutionBudget>> = [];
function budget(limit = 2): ReturnType<typeof createExecutionBudget> {
  const instance = createExecutionBudget(limit, path.join(directory, 'budget.db'));
  budgets.push(instance);
  return instance;
}

beforeEach(() => {
  vi.clearAllMocks();
  directory = mkdtempSync(path.join(os.tmpdir(), 'po-budget-test-'));
});
afterEach(() => {
  for (const instance of budgets.splice(0)) instance.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('shared execution admission', () => {
  it('keeps 100 logical jobs inside two execution slots', async () => {
    const instance = budget();
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 100 }, async () => {
        const release = await instance.acquire();
        running += 1;
        peak = Math.max(peak, running);
        await delay(1);
        running -= 1;
        release();
        release();
      }),
    );
    expect(peak).toBe(2);
    expect(instance.getSnapshot()).toEqual({ running: 0, queued: 0, limit: 2 });
  });

  it('shares permits between independent budget instances', async () => {
    const first = budget(1);
    const second = budget(1);
    const release = await first.acquire();
    const entered = vi.fn();
    const pending = second.acquire().then((lease) => {
      entered();
      return lease;
    });
    await delay(25);
    expect(entered).not.toHaveBeenCalled();
    release();
    const next = await pending;
    expect(entered).toHaveBeenCalledOnce();
    next();
  });

  it('honors the smaller active limit when hosts have different settings', async () => {
    const first = budget(1);
    const second = budget(4);
    const release = await first.acquire();
    const controller = new AbortController();
    const rejected = expect(second.acquire(controller.signal)).rejects.toThrow('cancelled');
    await delay(10);
    expect(second.getSnapshot().running).toBe(0);
    controller.abort(new Error('cancelled'));
    await rejected;
    release();
  });

  it('does not block the event loop while another connection holds the write lock', async () => {
    const instance = budget(1);
    const initial = await instance.acquire();
    initial();
    const db = new DatabaseSync(path.join(directory, 'budget.db'));
    db.exec('BEGIN IMMEDIATE');
    let advanced = false;
    const pending = instance.acquire();
    await delay(10).then(() => {
      advanced = true;
    });
    expect(advanced).toBe(true);
    expect(instance.getSnapshot().running).toBe(0);
    db.exec('COMMIT');
    db.close();
    (await pending)();
  });

  it('retries a busy release without over-admitting work', async () => {
    const instance = budget(1);
    const release = await instance.acquire();
    const db = new DatabaseSync(path.join(directory, 'budget.db'));
    db.exec('BEGIN IMMEDIATE');
    release();
    expect(instance.getSnapshot().running).toBe(1);
    const pending = instance.acquire();
    db.exec('COMMIT');
    db.close();
    (await pending)();
    expect(instance.getSnapshot().running).toBe(0);
  });

  it('keeps a queued retry alive after a busy release', async () => {
    const source = new URL('../src/services/executionBudget/index.ts', import.meta.url).href;
    const databasePath = path.join(directory, 'retry.db');
    const script = `${SOURCE_RESOLVER}
import {DatabaseSync} from 'node:sqlite';
const {createExecutionBudget} = await import(${JSON.stringify(source)});
const budget=createExecutionBudget(1,${JSON.stringify(databasePath)});
const release=await budget.acquire();
const lock=new DatabaseSync(${JSON.stringify(databasePath)});
lock.exec('BEGIN IMMEDIATE');
release();
const pending=budget.acquire();
lock.exec('COMMIT'); lock.close();
(await pending)(); budget.close();`;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', resolve);
    });
    expect(exitCode, stderr).toBe(0);
  });

  it('keeps another independent consumer operational after a server budget closes', async () => {
    const environment = { PO_RUNNER_BUDGET_DB: path.join(directory, 'server.db'), PO_RUNNER_MAX_HEAVY_JOBS: '1' };
    const first = createServerExecutionBudget(environment);
    const second = createServerExecutionBudget(environment);
    budgets.push(first, second);
    expect(first).not.toBe(second);
    const release = await first.acquire();
    const pending = second.acquire();
    first.close();
    release();
    const next = await pending;
    next();
    expect(second.getSnapshot()).toEqual({ running: 0, queued: 0, limit: 1 });
  });

  it('does not reclaim a dead owner while its attached child is alive', async () => {
    const instance = budget(1);
    const initial = await instance.acquire();
    initial();
    const db = new DatabaseSync(path.join(directory, 'budget.db'));
    // The invalid PID represents an owner that cannot still be running.
    db.prepare('INSERT INTO execution_leases VALUES (?, ?, ?, ?)').run('orphan', -1, process.pid, 1);
    const controller = new AbortController();
    const pending = expect(instance.acquire(controller.signal)).rejects.toThrow('cancelled');
    await delay(10);
    expect(instance.getSnapshot().running).toBe(0);
    controller.abort(new Error('cancelled'));
    await pending;
    db.exec('DELETE FROM execution_leases');
    db.close();
  });

  it('reclaims permits only after both recorded processes are gone', async () => {
    const instance = budget(1);
    const initial = await instance.acquire();
    initial();
    const db = new DatabaseSync(path.join(directory, 'budget.db'));
    db.prepare('INSERT INTO execution_leases VALUES (?, ?, ?, ?)').run('dead', -1, -1, 1);
    const release = await instance.acquire();
    await release.attachProcess?.(process.pid);
    const row = db.prepare('SELECT child_pid FROM execution_leases').get();
    expect(row?.child_pid).toBe(process.pid);
    release();
    expect(db.prepare('SELECT COUNT(*) AS n FROM execution_leases').get()?.n).toBe(0);
    db.close();
  });

  it.skipIf(process.platform === 'win32')('reclaims a dead owner lease whose child is an unreaped zombie', async () => {
    const parent = spawn(
      'python3',
      ['-c', 'import os, time; pid = os.fork(); os._exit(0) if pid == 0 else (print(pid, flush=True), time.sleep(10))'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const db = new DatabaseSync(path.join(directory, 'budget.db'));
    try {
      const zombiePid = await new Promise<number>((resolve, reject) => {
        let buffer = '';
        parent.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const line = buffer.split('\n')[0]?.trim();
          if (line && /^\d+$/.test(line)) resolve(Number(line));
        });
        parent.once('error', reject);
        parent.once('exit', () => reject(new Error('zombie helper exited before reporting child pid')));
      });
      await delay(50);
      const instance = budget(1);
      const initial = await instance.acquire();
      initial();
      db.prepare('INSERT INTO execution_leases VALUES (?, ?, ?, ?)').run('zombie-owner', -1, zombiePid, 1);
      const release = await instance.acquire();
      release();
      expect(db.prepare('SELECT COUNT(*) AS n FROM execution_leases').get()?.n).toBe(0);
    } finally {
      db.close();
      parent.kill('SIGKILL');
    }
  });
  it('cancels queued work and closes without prematurely releasing an active owner', async () => {
    const instance = budget(1);
    const release = await instance.acquire();
    const pending = expect(instance.acquire()).rejects.toThrow('closed');
    instance.close();
    await pending;
    expect(instance.getSnapshot().running).toBe(1);
    await expect(instance.acquire()).rejects.toThrow('closed');
    release();
    expect(instance.getSnapshot().running).toBe(0);
  });

  it('reuses freed FIFO positions after abort, without notifying rejected enqueues', async () => {
    const instance = createExecutionBudget(1);
    budgets.push(instance);
    const held = await instance.acquire();
    const controllers = Array.from({ length: 128 }, () => new AbortController());
    const onQueued = vi.fn();
    const requests = controllers.map(({ signal }) => instance.acquire(signal, { onQueued }).catch((error) => error));
    expect(onQueued).toHaveBeenLastCalledWith({ position: 128, buckets: ['heavy'] });
    const full = vi.fn();
    await expect(instance.acquire(undefined, { onQueued: full })).rejects.toThrow('queue is full');
    expect(full).not.toHaveBeenCalled();
    controllers[0]!.abort(new Error('cancelled'));
    expect(instance.getSnapshot().queued).toBe(127);
    const replacement = instance.acquire(undefined, { onQueued });
    expect(onQueued).toHaveBeenLastCalledWith({ position: 128, buckets: ['heavy'] });
    held();
    const first = await requests[1];
    expect(typeof first).toBe('function');
    for (const controller of controllers.slice(2)) controller.abort();
    first();
    (await replacement)();
    expect((await requests[0]).message).toBe('cancelled');
    await Promise.all(requests);
  });

  it('does not grant a queued request before its callback succeeds', async () => {
    const instance = createExecutionBudget(1);
    budgets.push(instance);
    const held = await instance.acquire();
    let rejectNotice!: (reason: Error) => void;
    const pending = instance.acquire(undefined, {
      onQueued: () =>
        new Promise<void>((_, reject) => {
          rejectNotice = reject;
        }),
    });
    const rejected = expect(pending).rejects.toThrow('persistence failed');
    held();
    await delay(10);
    expect(instance.getSnapshot()).toEqual({ running: 0, queued: 1, limit: 1 });
    rejectNotice(new Error('persistence failed'));
    await rejected;
    (await instance.acquire())();
  });

  const caps = [
    { id: 'a', limit: 1, commands: ['cargo'] },
    { id: 'b', limit: 1, commands: ['xcodebuild'] },
  ];

  it('shares overlapping, but not disjoint, named caps across Node processes with no partial claim', async () => {
    const source = new URL('../src/services/executionBudget/index.ts', import.meta.url).href;
    const file = path.join(directory, 'named.db');
    const instance = createExecutionBudget(1, file, caps);
    budgets.push(instance);
    const held = await instance.acquire(undefined, { buckets: ['a'] });
    const script = `${SOURCE_RESOLVER}
      const {createExecutionBudget} = await import(${JSON.stringify(source)});
      const options = ${JSON.stringify(caps)};
      options[0].limit = 4;
      const budget = createExecutionBudget(1, ${JSON.stringify(file)}, options);
      (await budget.acquire(undefined, { buckets: ['b'] }))();
      const release = await budget.acquire(undefined, { buckets: ['b', 'a', 'a'], onQueued: info => { process.send(info); } });
      release(); budget.close(); process.disconnect();`;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    try {
      const info = await Promise.race([
        new Promise((resolve) => child.once('message', resolve)),
        exit.then((code) => {
          throw new Error(`Child exited before queueing (${code}): ${stderr}`);
        }),
      ]);
      expect(info).toEqual({ position: 1, buckets: ['a', 'b'] });
      // The child's failed all-or-none claim did not reserve b. Named-only work also
      // leaves capacity for older hosts that count every row in execution_leases.
      const abort = AbortSignal.timeout(500);
      const disjoint = await instance.acquire(abort, { buckets: ['heavy', 'b'] });
      disjoint();
      held();
      expect(await exit, stderr).toBe(0);
    } finally {
      held();
      if (child.exitCode === null) child.kill();
    }
  });

  it('preserves named child ownership and still admits leases against a legacy schema', async () => {
    const file = path.join(directory, 'legacy.db');
    const db = new DatabaseSync(file);
    db.exec(
      'CREATE TABLE execution_leases (token TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, child_pid INTEGER, job_limit INTEGER NOT NULL)',
    );
    db.prepare('INSERT INTO execution_leases VALUES (?, ?, NULL, 1)').run('legacy', process.pid);
    const instance = createExecutionBudget(1, file, caps);
    budgets.push(instance);
    await expect(instance.acquire(AbortSignal.timeout(100))).rejects.toThrow();
    const named = await instance.acquire(undefined, { buckets: ['a', 'b'] });
    await named.attachProcess?.(process.pid);
    db.exec('UPDATE execution_lease_buckets SET owner_pid = -1');
    await expect(instance.acquire(AbortSignal.timeout(100), { buckets: ['a'] })).rejects.toThrow();
    expect(
      db
        .prepare('SELECT child_pid FROM execution_lease_buckets')
        .all()
        .map((row) => row.child_pid),
    ).toEqual([process.pid, process.pid]);
    named();
    db.exec('DELETE FROM execution_leases');
    (await instance.acquire(undefined, { buckets: ['heavy', 'a', 'b'] }))();
    expect(db.prepare('SELECT COUNT(*) AS n FROM execution_lease_buckets').get()?.n).toBe(0);
    db.close();
  });

  it('enforces a shared limit across three real Node processes', async () => {
    const source = new URL('../src/services/executionBudget/index.ts', import.meta.url).href;
    const databasePath = path.join(directory, 'processes.db');
    let active = 0;
    let peak = 0;
    const children: ReturnType<typeof spawn>[] = [];
    try {
      await Promise.all(
        Array.from(
          { length: 3 },
          () =>
            new Promise<void>((resolve, reject) => {
              const script = `${SOURCE_RESOLVER}
          const {createExecutionBudget} = await import(${JSON.stringify(source)});
          const b=createExecutionBudget(1,${JSON.stringify(databasePath)});
          const release=await b.acquire();
          await release.attachProcess?.(process.pid);
          process.send('enter');
          await new Promise(r=>setTimeout(r,35));
          process.send('exit');
          release(); b.close(); process.disconnect();`;
              const child = spawn(
                process.execPath,
                ['--experimental-strip-types', '--input-type=module', '-e', script],
                { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
              );
              children.push(child);
              let stderr = '';
              child.stderr?.on('data', (data: Buffer) => {
                stderr += data.toString();
              });
              child.on('message', (message) => {
                active += message === 'enter' ? 1 : -1;
                peak = Math.max(peak, active);
              });
              child.on('error', reject);
              child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
            }),
        ),
      );
      expect(peak).toBe(1);
      expect(active).toBe(0);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
  }, 10_000);
});
