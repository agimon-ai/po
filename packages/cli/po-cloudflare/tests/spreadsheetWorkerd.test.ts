import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const spreadsheet = path.resolve(import.meta.dirname, '../../../../layers/web/po-spreadsheet');
const requireSpreadsheet = createRequire(path.join(spreadsheet, 'package.json'));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-spreadsheet-'));
const session = path.join(out, 'session');
let server: TestHarness;

beforeAll(async () => {
  // Fresh plugins per build: the wasm plugin remembers every module it resolved.
  const options = () =>
    ({
      config: false,
      dts: false,
      format: 'esm',
      platform: 'neutral',
      logLevel: 'silent',
      ...edgeInputOptions(['@agimon-ai/po-spreadsheet']),
    }) as const;
  await build({
    ...options(),
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/spreadsheet/entry.ts') },
    outDir: out,
    clean: true,
  });
  // The session's own build of the package, on its own, as the objects Worker bundles it.
  await build({
    ...options(),
    entry: { root: path.join(spreadsheet, 'src/extensions/workspaces/sessions/(backend)/root.server.ts') },
    outDir: session,
    clean: true,
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-spreadsheet',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'SPREADSHEETS', class_name: 'SpreadsheetEngineObject' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['SpreadsheetEngineObject'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('Spreadsheet engine Worker in workerd', () => {
  it('ships the actual installed GridCraft binary as a compiled module', () => {
    expect(
      fs
        .readFileSync(path.join(out, 'po_wasm_bg.wasm'))
        .equals(fs.readFileSync(requireSpreadsheet.resolve('@agimon-ai/gridcraft-wasm/wasm'))),
    ).toBe(true);
    const code = fs
      .readdirSync(out)
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(out, file), 'utf8'))
      .join('\n');
    expect(code).toContain('from "./po_wasm_bg.wasm"');
    expect(code).not.toContain('node:worker_threads');
    expect(code).not.toContain('import.meta.resolve');
  });

  it('keeps the WASM out of the session build', () => {
    const files = fs.readdirSync(session);
    expect(files).toContain('root.js');
    expect(files.filter((file) => file.endsWith('.wasm'))).toEqual([]);
    const code = files
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(session, file), 'utf8'))
      .join('\n');
    // zip.js native disables its default wasmURI. Reject actual module imports and any GridCraft URL.
    expect(code).not.toContain('po_wasm_bg.wasm');
    expect(code).not.toMatch(/\b(?:from|import)\s*\(?\s*['"][^'"]+\.wasm['"]/);
  });

  it('opens, edits, saves and reopens the real workbook with recalculated formulas', async () => {
    const response = await server.fetch('/', {
      method: 'POST',
      body: fs.readFileSync(path.join(spreadsheet, 'tests/fixtures/spike.xlsx')),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      before: { sheet: { rows: { text: string; input: string }[][] } };
      after: { sheet: { rows: { text: string; input: string }[][] } };
      savedBytes: number;
      stopped: boolean;
      lone: [boolean, boolean];
      capped: { newest: boolean; oldest: boolean };
    };
    expect(result.savedBytes).toBeGreaterThan(0);
    expect(result.before.sheet.rows[0]).toMatchObject([{ text: '2' }, { text: '4', input: '=A1*2' }]);
    expect(result.after.sheet.rows[0]).toMatchObject([
      { text: '7', input: '7' },
      { text: '14', input: '=A1*2' },
    ]);
    expect(result.stopped).toBe(true);
    expect(result.lone).toEqual([true, true]);
    expect(result.capped).toEqual({ newest: false, oldest: true });
  });
});
