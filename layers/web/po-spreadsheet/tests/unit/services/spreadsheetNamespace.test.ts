import { copyFile, mkdtemp, readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { makePlatform, replaceRootBoundFile } from '@agimon-ai/po-core/platform';
import { createNodePlatformLayer, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createSpreadsheetApi } from '../../../src/services/spreadsheetApi';
import { workerEngine } from '../../../src/services/spreadsheetEngine';
import { createSpreadsheetNamespace } from '../../../src/services/spreadsheetNamespace';
import type { SpreadsheetView } from '../../../src/types/spreadsheetApi';

const fixture = new URL('../../fixtures/spike.xlsx', import.meta.url);

type Member = (input: unknown) => Promise<SpreadsheetView>;

async function bind(sessionId = 's1') {
  const cwd = await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-namespace-'));
  await copyFile(fixture, path.join(cwd, 'book.xlsx'));
  const api = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    path,
    cwd,
    files: { canonical: realpath, size: async (file) => (await stat(file)).size, read: readFile },
    save: ({ root, relative, bytes, expectedSha256 }) =>
      replaceRootBoundFile({
        path,
        root,
        relativePath: relative,
        bytes,
        expectedSha256,
        maxBytes: 25 * 1024 * 1024,
        guardedFiles: nodeGuardedFiles,
      }),
    engine: workerEngine({
      glue: import.meta.resolve('@agimon-ai/gridcraft-wasm'),
      binary: () => readFile(new URL(import.meta.resolve('@agimon-ai/gridcraft-wasm/wasm'))),
      workerThreads: Effect.runSync(Effect.provide(makePlatform, createNodePlatformLayer())).workerThreads,
    }),
  });
  const disposers: (() => void)[] = [];
  const controller = new AbortController();
  const run = {
    sessionId,
    signal: controller.signal,
    onDispose: (dispose: () => void) => disposers.push(dispose),
  } as unknown as PoCodemodeRun;
  const namespace = createSpreadsheetNamespace({
    sessionId: 's1',
    assertAvailable: vi.fn(),
    request: (target, init) => api.app.request(target, init),
  });
  const members = namespace.bind(run) as Record<string, Member>;
  return { namespace, run, cwd, api, members, controller, dispose: () => disposers.forEach((dispose) => dispose()) };
}

describe('the spreadsheet namespace', () => {
  it('refuses another session, bad input, an aborted run and a disposed run', async () => {
    await expect(bind('other')).rejects.toThrow('another session');
    const { api, members, controller, dispose } = await bind();
    await expect(members.read!({ path: 'book.xlsx', extra: 1 })).rejects.toThrow(TypeError);
    await expect(members.setCells!({ path: 'book.xlsx', sheet: 'Open', cells: [] })).rejects.toThrow(TypeError);
    dispose();
    await expect(members.read!({ path: 'book.xlsx' })).rejects.toThrow('disposed');
    controller.abort();
    await expect(members.read!({ path: 'book.xlsx' })).rejects.toThrow();
    await Effect.runPromise(api.close);
  });

  it('edits through the session API and reports its refusals', async () => {
    const { cwd, api, members } = await bind();
    const opened = await members.read!({ path: 'book.xlsx' });
    expect(opened.sheet.name).toBe('Open');
    const edited = await members.setCells!({
      path: 'book.xlsx',
      sheet: 'Open',
      cells: [{ cell: 'A1', input: '7' }],
      revision: opened.revision,
    });
    expect(edited.sheet.rows[0]?.[1]?.text).toBe('14');
    expect(edited.file.state).toBe('saved');
    expect(await readFile(path.join(cwd, 'book.xlsx'))).not.toEqual(await readFile(fixture));
    await expect(
      members.setCells!({ path: 'book.xlsx', sheet: 'Locked', cells: [{ cell: 'A1', input: '9' }] }),
    ).rejects.toThrow(/^PROTECTED_SHEET:/);
    await expect(
      members.setCells!({ path: 'book.xlsx', sheet: 'Open', cells: [{ cell: 'A2', input: '1' }], revision: 0 }),
    ).rejects.toThrow(/^STALE_DOCUMENT:/);
    expect((await members.undo!({ path: 'book.xlsx', sheet: 'Open' })).sheet.rows[0]?.[0]?.text).not.toBe('7');
    await Effect.runPromise(api.close);
  });
});

it('matches the discovery contract', async () => {
  assertCodemodeContract(await bind());
});
