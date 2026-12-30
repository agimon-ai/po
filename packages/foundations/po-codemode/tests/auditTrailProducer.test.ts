import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFsModule, type FsCommittedReport } from '../src/services/fsModule';

describe('po-codemode fsModule audit trail producer', () => {
  let root: string;
  let fs: NodeExecutionEnv;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'po-codemode-audit-'));
    fs = new NodeExecutionEnv({ cwd: root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeFs(
    onCommitted: (report: FsCommittedReport) => void | Promise<void>,
    run?: Parameters<typeof createFsModule>[4],
  ) {
    const mod = createFsModule(
      fs,
      root,
      new AbortController().signal,
      (program) => Effect.runPromiseExit(program),
      run,
      undefined,
      onCommitted,
    );
    return mod.promises as Record<string, (...args: unknown[]) => Promise<unknown>>;
  }

  it('reports writeFile, appendFile, copyFile, rename, unlink, and rm on commit', async () => {
    const reports: FsCommittedReport[] = [];
    const promises = makeFs((report) => {
      reports.push(report);
    });

    const a = join(root, 'a.txt');
    const b = join(root, 'b.txt');
    const c = join(root, 'c.txt');
    const d = join(root, 'd.txt');

    await promises.writeFile!(a, 'hello');
    await promises.appendFile!(a, ' world');
    await promises.copyFile!(a, b);
    await promises.rename!(b, c);
    await promises.unlink!(c);
    await promises.writeFile!(d, 'temp');
    await promises.rm!(d);

    expect(
      reports.map((r) => ({ producer: r.producer, action: r.action, path: r.path, previousPath: r.previousPath })),
    ).toEqual([
      { producer: 'po-codemode:fs.writeFile', action: 'update', path: a, previousPath: undefined },
      { producer: 'po-codemode:fs.appendFile', action: 'update', path: a, previousPath: undefined },
      { producer: 'po-codemode:fs.copyFile', action: 'copy', path: b, previousPath: a },
      { producer: 'po-codemode:fs.rename', action: 'move', path: c, previousPath: b },
      { producer: 'po-codemode:fs.unlink', action: 'delete', path: c, previousPath: undefined },
      { producer: 'po-codemode:fs.writeFile', action: 'update', path: d, previousPath: undefined },
      { producer: 'po-codemode:fs.rm', action: 'delete', path: d, previousPath: undefined },
    ]);
    for (const report of reports) expect(report.mutationKey.length).toBeGreaterThan(0);
  });

  it('does not report failed operations', async () => {
    const onCommitted = vi.fn();
    const promises = makeFs(onCommitted);

    await expect(promises.unlink!(join(root, 'missing.txt'))).rejects.toThrow();
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('preserves a committed write even when the audit callback throws', async () => {
    const onCommitted = vi.fn(async () => {
      throw new Error('audit store down');
    });
    const promises = makeFs(onCommitted);
    const target = join(root, 'ok.txt');

    await promises.writeFile!(target, 'saved');
    expect(await readFile(target, 'utf8')).toBe('saved');
    expect(onCommitted).toHaveBeenCalledTimes(1);
  });

  it('ignores no-ops but preserves flags, failures and empty creation', async () => {
    const report = vi.fn();
    const api = makeFs(report);
    await api.appendFile!('x', '');
    await api.writeFile!('x', 'é');
    await api.writeFile!('x', 'c3a9', 'hex');
    await api.appendFile!('x', '');
    await api.writeFile!('x', '', { flag: 'a' });
    await api.rename!('x', './x');
    await api.copyFile!('x', './x');
    await api.rm!('missing', { force: true });
    await expect(api.writeFile!('x', 'é', { flag: 'wx' })).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(api.rename!('missing', 'missing')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(report).toHaveBeenCalledTimes(2);
    await api.appendFile!('x', '', { flag: 'w' });
    expect(await readFile(join(root, 'x'), 'utf8')).toBe('');
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('compares current bytes in bounded reads and still executes identical writes', async () => {
    const report = vi.fn();
    const api = makeFs(report);
    const fullRead = vi.spyOn(fs, 'readBinaryFile');
    const writes = vi.spyOn(fs, 'writeFile');
    const bytes = new Uint8Array(1024 * 1024 + 2).subarray(1);
    const path = join(root, 'large');
    await api.writeFile!(path, bytes);
    await api.writeFile!(path, bytes);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(1);
    const changed = bytes.slice();
    changed[changed.length - 1] = 1;
    await writeFile(path, changed);
    await api.writeFile!(path, bytes);
    expect(report).toHaveBeenCalledTimes(2);
    expect(fullRead).not.toHaveBeenCalled();
  });

  it('awaits reporting inside the executed hook, not on short circuit', async () => {
    const reported = vi.fn();
    const api = makeFs(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        reported();
      },
      {
        operation: async <T>(
          call: { args: readonly unknown[] },
          perform: (args: readonly unknown[]) => Promise<T>,
        ) => ({
          value:
            call.args[0] === join(root, 'skip')
              ? (undefined as T)
              : await perform([join(root, 'actual'), call.args[1]]),
          notes: [],
        }),
      },
    );
    await api.writeFile!('skip', 'x');
    await api.writeFile!('original', 'x');
    expect(reported).toHaveBeenCalledTimes(1);
    await api.writeFile!('original', 'x');
    expect(reported).toHaveBeenCalledTimes(1);
  });
});
