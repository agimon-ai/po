import { copyFile, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';

import {
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';
import { makePlatform, replaceRootBoundFile } from '@agimon-ai/po-core/platform';
import type { AuditTrailService, CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatformLayer, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createSpreadsheetApi } from '../../src/services/spreadsheetApi';
import { workerEngine } from '../../src/services/spreadsheetEngine';
import type { SpreadsheetEditRequest, SpreadsheetView } from '../../src/types/spreadsheetApi';

const fixture = new URL('../fixtures/spike.xlsx', import.meta.url);

function makeAudit(): { recorded: CommittedAuditMutation[]; service: AuditTrailService } {
  const recorded: CommittedAuditMutation[] = [];
  return {
    recorded,
    service: {
      recordCommitted: async (input) => {
        recorded.push(input);
      },
      history: async () => ({ entries: [] }),
    },
  };
}

function withExtraPart(zip: Uint8Array, name: string, content: string): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.byteLength - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  const count = view.getUint16(end + 10, true);
  const directory = view.getUint32(end + 16, true);
  const file = Buffer.from(name);
  const data = Buffer.from(content);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(file.length, 28);
  central.writeUInt32LE(directory, 42);
  const entries = Buffer.concat([zip.subarray(0, directory), local, file, data]);
  const directories = Buffer.concat([zip.subarray(directory, end), central, file]);
  const tail = Buffer.from(zip.subarray(end, end + 22));
  tail.writeUInt16LE(count + 1, 8);
  tail.writeUInt16LE(count + 1, 10);
  tail.writeUInt32LE(directories.length, 12);
  tail.writeUInt32LE(entries.length, 16);
  return Buffer.concat([entries, directories, tail]);
}

async function setup(options: {
  auditTrail?: () => AuditTrailService | undefined;
  onNotice?: (message: string) => void;
  saveOverride?: Parameters<typeof createSpreadsheetApi>[0]['save'];
}) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-audit-')));
  const artifacts = await realpath(await mkdtemp(path.join(tmpdir(), 'po-spreadsheet-audit-art-')));
  await copyFile(fixture, path.join(cwd, 'book.xlsx'));
  await copyFile(fixture, path.join(artifacts, 'shared.xlsx'));
  const raw = await readFile(fixture);
  await writeFile(path.join(cwd, 'lossy.xlsx'), withExtraPart(raw, 'xl/charts/chart1.xml', '<chart/>'));

  const api = createSpreadsheetApi({
    invocation: { runExit: Effect.runPromiseExit },
    path,
    cwd,
    artifactRoot: artifacts,
    onNotice: options.onNotice,
    auditTrail: options.auditTrail,
    files: { canonical: realpath, size: async (file) => (await stat(file)).size, read: readFile },
    save:
      options.saveOverride ??
      (({ root, relative, bytes, expectedSha256 }) =>
        replaceRootBoundFile({
          path,
          root,
          relativePath: relative,
          bytes,
          expectedSha256,
          maxBytes: 25 * 1024 * 1024,
          guardedFiles: nodeGuardedFiles,
        })),
    engine: workerEngine({
      glue: import.meta.resolve('@agimon-ai/gridcraft-wasm'),
      binary: () => readFile(new URL(import.meta.resolve('@agimon-ai/gridcraft-wasm/wasm'))),
      workerThreads: Effect.runSync(Effect.provide(makePlatform, createNodePlatformLayer())).workerThreads,
    }),
  });

  const open = async (requested: string) =>
    (await (await api.app.request(`/workbook?path=${encodeURIComponent(requested)}`)).json()) as SpreadsheetView;
  const editHttp = (body: Partial<SpreadsheetEditRequest>, headers: Record<string, string> = {}) =>
    api.app.request('/workbook/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const editAssistant = (body: Partial<SpreadsheetEditRequest>) =>
    api.fetchAsAssistant(
      new Request('http://localhost/workbook/edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const consentHttp = (body: { path: string; sheet: string }) =>
    api.app.request('/workbook/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const dispose = async () => {
    await Effect.runPromise(api.close);
    await rm(cwd, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  };

  return { cwd, artifacts, api, open, editHttp, editAssistant, consentHttp, dispose };
}

describe('spreadsheet audit trail instrumentation', () => {
  it('distinguishes unknown HTTP, verified HTTP, and assistant saves', async () => {
    const audit = makeAudit();
    const fx = await setup({ auditTrail: () => audit.service });
    try {
      const initial = await fx.open('book.xlsx');
      const sheet = initial.sheet.name;

      // 1. Unverified HTTP edit -> caller: null
      const r1 = await fx.editHttp({
        path: 'book.xlsx',
        sheet,
        edits: [{ kind: 'setCell', cell: 'A1', input: 'http' }],
      });
      expect(r1.status).toBe(200);
      expect(audit.recorded).toHaveLength(1);
      expect(audit.recorded[0]).toMatchObject({
        resource: { kind: 'file', path: path.join(fx.cwd, 'book.xlsx') },
        action: 'update',
        producer: 'po-spreadsheet',
        caller: null,
      });

      // 2. Verified HTTP edit -> decoded PoApiCaller
      const r2 = await fx.editHttp(
        {
          path: 'book.xlsx',
          sheet,
          edits: [{ kind: 'setCell', cell: 'A2', input: 'verified' }],
        },
        {
          [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
          [PO_API_CALLER_DEVICE_ID_HEADER]: 'dev-1',
          [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
          [PO_API_CALLER_ACCESS_HEADER]: 'owner',
        },
      );
      expect(r2.status).toBe(200);
      expect(audit.recorded).toHaveLength(2);
      expect(audit.recorded[1]).toMatchObject({
        action: 'update',
        caller: { locality: 'remote', deviceId: 'dev-1', stepUp: 'verified', access: 'owner' },
      });

      // 3. In-process assistant edit -> omitted caller
      const r3 = await fx.editAssistant({
        path: 'book.xlsx',
        sheet,
        edits: [{ kind: 'setCell', cell: 'A3', input: 'assistant' }],
      });
      expect(r3.status).toBe(200);
      expect(audit.recorded).toHaveLength(3);
      expect('caller' in audit.recorded[2]!).toBe(false);

      // 4. Failed validation edit (applied === 0) records nothing
      const r4 = await fx.editHttp({
        path: 'book.xlsx',
        sheet,
        edits: [{ kind: 'setCell', cell: 'INVALID', input: 'nope' }],
      });
      expect(r4.status).toBe(400);
      expect(audit.recorded).toHaveLength(3);

      // 5. Read-only artifact edit never saves and records nothing
      const art = await fx.open('artifact:shared.xlsx');
      const r5 = await fx.editHttp({
        path: 'artifact:shared.xlsx',
        sheet: art.sheet.name,
        edits: [{ kind: 'setCell', cell: 'A1', input: 'memory-only' }],
      });
      expect(r5.status).toBe(200);
      expect(audit.recorded).toHaveLength(3);
    } finally {
      await fx.dispose();
    }
  });

  it('excludes unconsented edits and consent-only requests, then records once consent persists edits', async () => {
    const audit = makeAudit();
    const fx = await setup({ auditTrail: () => audit.service });
    try {
      const lossy = await fx.open('lossy.xlsx');
      const sheet = lossy.sheet.name;

      // Consent alone with revision 0 does not save -> no audit record
      const c0 = await fx.consentHttp({ path: 'lossy.xlsx', sheet });
      expect(c0.status).toBe(200);
      expect(audit.recorded).toHaveLength(0);

      // Fresh lossy file edited before consent stays in memory -> no audit record
      const fx2 = await setup({ auditTrail: () => audit.service });
      try {
        const lossy2 = await fx2.open('lossy.xlsx');
        const e1 = await fx2.editHttp({
          path: 'lossy.xlsx',
          sheet: lossy2.sheet.name,
          edits: [{ kind: 'setCell', cell: 'B1', input: 'pending' }],
        });
        expect(e1.status).toBe(200);
        expect(audit.recorded).toHaveLength(0);

        // Consent now saves the pending edits -> records once
        const c1 = await fx2.consentHttp({ path: 'lossy.xlsx', sheet: lossy2.sheet.name });
        expect(c1.status).toBe(200);
        expect(audit.recorded).toHaveLength(1);
        expect(audit.recorded[0]).toMatchObject({
          resource: { kind: 'file', path: path.join(fx2.cwd, 'lossy.xlsx') },
          action: 'update',
          producer: 'po-spreadsheet',
          caller: null,
        });
      } finally {
        await fx2.dispose();
      }
    } finally {
      await fx.dispose();
    }
  });

  it('records nothing on save conflict and preserves committed save when audit fails', async () => {
    const audit = makeAudit();
    const fxConflict = await setup({
      auditTrail: () => audit.service,
      saveOverride: async () => {
        const error = new Error('conflict') as Error & { status: number };
        error.status = 409;
        throw error;
      },
    });
    try {
      const initial = await fxConflict.open('book.xlsx');
      const res = await fxConflict.editHttp({
        path: 'book.xlsx',
        sheet: initial.sheet.name,
        edits: [{ kind: 'setCell', cell: 'A1', input: 'stale' }],
      });
      expect(res.status).toBe(409);
      expect(audit.recorded).toHaveLength(0);
    } finally {
      await fxConflict.dispose();
    }

    const onNotice = vi.fn();
    const fxFail = await setup({
      onNotice,
      auditTrail: () => ({
        recordCommitted: async () => {
          throw new Error('audit down');
        },
        history: async () => ({ entries: [] }),
      }),
    });
    try {
      const initial = await fxFail.open('book.xlsx');
      const res = await fxFail.editHttp({
        path: 'book.xlsx',
        sheet: initial.sheet.name,
        edits: [{ kind: 'setCell', cell: 'A1', input: 'saved' }],
      });
      expect(res.status).toBe(200);
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Spreadsheet audit trail recording failed'));
    } finally {
      await fxFail.dispose();
    }
  });
});
