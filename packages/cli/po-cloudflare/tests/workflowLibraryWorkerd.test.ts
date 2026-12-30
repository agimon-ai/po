// The owner's workflow table on real Durable Object SQLite in workerd, which an in-memory SQLite only approximates.
// The fixture goes through the Worker's edge build, then wrangler's test harness serves the output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-workflow-library-'));
let server: TestHarness;

async function call<T>(route: string): Promise<T> {
  const response = await server.fetch(`/${route}`);
  const body = (await response.json()) as T;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/workflowLibrary/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-workflow-library',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'WorkflowLibraryProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['WorkflowLibraryProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}, 120_000);

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('workflow library in a Durable Object', () => {
  it('stores, replaces and renames definitions, and keeps sets apart', async () => {
    expect(await call('write')).toEqual({
      taken: false,
      renamed: true,
      missing: expect.stringMatching(/no longer stored/),
    });
    expect(await call('read')).toEqual({
      org: ['draft.workflow.yaml', 'ship.workflow.yaml'],
      personal: ['mine.workflow.yaml'],
      other: [],
      text: 'name: Ship it\n',
    });
  });

  it('scaffolds into the org and personal sets through the session file system, landing in the owner table', async () => {
    const result = await call<{ org: string[]; personal: string[] }>('scaffold');
    expect(result).toEqual({
      paths: {
        org: '/home/po/.po/workflows/org/review.workflow.yml',
        personal: '/home/po/.po/workflows/personal/mine.workflow.yml',
      },
      again: expect.stringMatching(/already exists/),
      nested: expect.stringMatching(/plain file name/),
      unknown: expect.stringMatching(/Unknown workflow source "team".*repo, org, personal/),
      org: expect.arrayContaining(['review.workflow.yml']),
      personal: ['mine.workflow.yml'],
      removed: true,
      orgText: expect.any(Number),
    });
    // The staged temporary file is renamed away, and a removed file leaves the set.
    expect(result.org.filter((name) => name.includes('.scaffold-') || name.startsWith('gone'))).toEqual([]);
  });
});
