import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-private-services-'));
let server: TestHarness;

beforeAll(async () => {
  await build({
    entry: {
      worker: 'tests/fixtures/providerBinding/entry.ts',
      providers: 'src/bin/providers.ts',
      images: 'src/bin/images.ts',
      codemode: 'src/bin/codeMode.ts',
    },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([], undefined, { splitImages: true, splitProviders: true, splitCodeMode: true }),
  });
  const workers = ['worker', 'providers', 'images', 'codemode'].map((name) => {
    const configPath = name + '.json';
    fs.writeFileSync(
      path.join(out, configPath),
      JSON.stringify({
        name,
        main: name + '.js',
        compatibility_date: '2026-10-01',
        compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
        ...(name === 'worker' && {
          durable_objects: {
            bindings: [
              { name: 'SESSIONS', class_name: 'TestSession' },
              { name: 'PO_CODEMODE', class_name: 'CodeModeObject', script_name: 'codemode' },
            ],
          },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['TestSession'] }],
        }),
        ...(name === 'codemode' && {
          durable_objects: { bindings: [{ name: 'PO_CODEMODE', class_name: 'CodeModeObject' }] },
          migrations: [{ tag: 'v1', new_sqlite_classes: ['CodeModeObject'] }],
        }),
        services:
          name === 'worker'
            ? [
                { binding: 'PO_PROVIDERS', service: 'providers' },
                { binding: 'PO_IMAGES', service: 'images' },
              ]
            : [],
      }),
    );
    return { configPath };
  });
  server = createTestHarness({ root: out, workers });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

it('streams the SDK response and tool call through private RPC with the request hooks', async () => {
  expect(await (await server.fetch('/')).json()).toMatchObject({
    observed: expect.arrayContaining(['payload', 'authorized', '200', 'text_delta', 'toolcall_end', 'done']),
    result: { stopReason: 'toolUse', content: [{ text: 'hello' }, { name: 'read', arguments: {} }] },
  });
});

it('cancels the remote provider during a response', async () => {
  expect(await (await server.fetch('/cancel')).json()).toMatchObject({
    observed: expect.arrayContaining(['200', 'error']),
    result: { stopReason: 'aborted' },
  });
});

it('does not send a request after the local payload hook refuses it', async () => {
  const reply = (await (await server.fetch('/deny')).json()) as { observed: string[] };
  expect(reply.observed).toEqual(['payload', 'error', expect.stringContaining('Request refused')]);
});

it('prepares an image using the independent image service', async () => {
  expect(await (await server.fetch('/image')).json()).toMatchObject({ mimeType: 'image/png' });
});

async function code(body: string) {
  return (await server.fetch('/code', { method: 'POST', body })).json();
}

it('runs QuickJS in another object with only explicitly granted session functions', async () => {
  expect(await code('globalThis.mark = true; return [await tools.answer(), typeof fetch, typeof env]')).toEqual({
    result: { ok: true, value: ['local:answer', 'undefined', 'undefined'] },
    diagnostics: [],
  });
  expect(await code('return typeof mark')).toMatchObject({ result: { ok: true, value: 'undefined' } });
});

it('keeps refusal metadata and distinguishes an original session error from a guest copy', async () => {
  expect(await code('try { await tools.write() } catch(e) { return e.code }')).toMatchObject({
    result: { value: 'DENIED' },
  });
  expect(await code('await tools.write()')).toMatchObject({ uncaught: 'original', result: { ok: false } });
  expect(await code('throw new Error("Approval required")')).toMatchObject({ uncaught: 'script' });
});

it('cancels a suspended remote script from the session', async () => {
  expect(await code('await tools.stop(); await new Promise(() => {})')).toMatchObject({
    result: { error: { kind: 'aborted' } },
  });
});
