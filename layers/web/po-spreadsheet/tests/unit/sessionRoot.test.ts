import { copyFile, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PO_AUTHOR_CONTRACT, type PoAuthorService } from '@agimon-ai/po-author';
import { PO_CODEMODE_CONTRACT, type PoCodemodeRun, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { makePlatform } from '@agimon-ai/po-core/platform';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatformLayer } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Context, Effect, Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import codemodeGuide from '../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-spreadsheet.server';
import helpGuide from '../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-spreadsheet.server';

type CanvasType = Parameters<PoAuthorService['registerCanvasType']>[0];

const fixture = new URL('../fixtures/spike.xlsx', import.meta.url);
const ok = <T>(value: T) => ({ ok: true as const, value });
const fs = {
  readBinaryFile: async (file: string) => ok(new Uint8Array(await readFile(file))),
  canonicalPath: async (file: string) => ok(await realpath(file)),
  fileInfo: async (file: string) => ok({ size: (await stat(file)).size }),
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function mount(cwd: string | undefined) {
  const span = vi.fn(Tracer.nativeTracer.span);
  const telemetry = {
    tracer: Tracer.make({ span }),
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => undefined,
  };
  const scope = await PoServerScope.open('session');
  cleanups.push(() => scope.dispose());
  let api: PoApi | undefined;
  const host = {
    scope: 'session',
    context: { cwd, sessionId: 's1', environment: {}, ...(cwd === undefined ? {} : { homeDirectory: cwd }) },
    registerApi(value: PoApi) {
      api = value;
      return { mounted: true, dispose() {} };
    },
  } as unknown as PoServerHostService;
  const nodePlatform = Effect.runSync(Effect.provide(makePlatform, createNodePlatformLayer()));
  await scope.serve({
    host,
    platform: {
      telemetry,
      asyncContext: nodePlatform.asyncContext,
      workerThreads: nodePlatform.workerThreads,
      packageResource: nodePackageResource,
      env: () => ({ ...fs, cleanup() {} }),
    } as never,
  });
  expect(await scope.install([serverPlugin])).toEqual([serverPlugin.name]);
  if (!api) throw new Error('Spreadsheet route was not registered');
  return { scope, api, span, close: () => scope.dispose() };
}

describe('the spreadsheet session root', () => {
  it('serves one API to the route and namespace, follows late Author and code mode, and stops both on close', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-root-'));
    cleanups.push(() => rm(cwd, { force: true, recursive: true }));
    await copyFile(fixture, path.join(cwd, 'book.xlsx'));
    const { scope, api, span, close } = await mount(cwd);
    const canvasDispose = vi.fn();
    const registerCanvasType = vi.fn((_type: CanvasType) => ({ dispose: canvasDispose }));
    const namespaceDispose = vi.fn();
    const register = vi.fn<PoCodemodeService['register']>(() => ({ dispose: namespaceDispose }));
    await scope.bind(PO_AUTHOR_CONTRACT, { registerCanvasType } as unknown as PoAuthorService);
    await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
    await vi.waitFor(() => expect(registerCanvasType).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    const canvas = registerCanvasType.mock.calls[0]![0];
    expect(canvas.match('Book.XLSX')).toBe(true);
    expect(canvas.match('book.csv')).toBe(false);
    expect(canvas.guide?.name).toBe('codemode-how-to-author-spreadsheet');

    expect(api.basePath).toBe('spreadsheet');
    const handler = api.start({ scope: 'session', onNotice() {} } as Parameters<PoApi['start']>[0]);
    const response = await handler.fetch(new Request('http://po/workbook?path=book.xlsx'));
    expect(response.status).toBe(200);
    const namespace = register.mock.calls[0]![1];
    const members = namespace.bind({
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose() {},
    } as PoCodemodeRun);
    expect(await (members.read as (input: { path: string }) => Promise<unknown>)({ path: 'book.xlsx' })).toMatchObject({
      sheet: { name: 'Open' },
    });
    const stale = await handler.fetch(
      new Request('http://po/workbook/edit', {
        method: 'POST',
        body: JSON.stringify({ path: 'book.xlsx', sheet: 'Open', revision: 999, edits: [{ kind: 'undo' }] }),
      }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: expect.stringMatching(/^STALE_DOCUMENT:/) });
    expect(await readFile(path.join(cwd, 'book.xlsx'))).toEqual(await readFile(fixture));
    expect(
      span.mock.results
        .filter((result) => result.type === 'return' && result.value.name === 'po_spreadsheet.request')
        .map((result) => [...result.value.attributes]),
    ).toEqual([[], [], []]);

    await close();
    expect(canvasDispose).toHaveBeenCalledOnce();
    expect(namespaceDispose).toHaveBeenCalledOnce();
  });

  it('mounts without an API when the session has no working directory', async () => {
    const { scope, api } = await mount(undefined);
    const register = vi.fn(() => ({ dispose: vi.fn() }));
    await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
    expect(register).not.toHaveBeenCalled();
    expect(() => api.start({ scope: 'session', onNotice() {} } as Parameters<PoApi['start']>[0])).toThrow(
      'session working directory',
    );
  });

  it('keeps the code-mode guide pinned and the Help guide gated', async () => {
    const build = (surface: typeof codemodeGuide) =>
      Effect.runPromise(
        buildContribution(
          surface,
          Context.make(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource) as Context.Context<never>,
        ),
      ) as Promise<{
        name: string;
        pinned?: boolean;
        when?: unknown;
        read(): Promise<string>;
      }>;
    const codemode = await build(codemodeGuide);
    const help = await build(helpGuide as unknown as typeof codemodeGuide);
    expect(codemode).toMatchObject({ name: 'codemode-how-to-spreadsheet', pinned: true });
    expect(await codemode.read()).toContain('spreadsheet');
    expect(help.name).toBe('help-how-to-spreadsheet');
    expect(help.when).toBeDefined();
  });
});
