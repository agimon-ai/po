import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';
import { RootBoundReplaceError, type PoGuardedFiles, type PoSpaceService } from '@agimon-ai/po-core/platform';
import type { AuditTrailService, CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAuthorDocumentApi } from '../../src/extensions/workspaces/sessions/(backend)/api/author/_lib/authorDocumentApi';

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function createGuardedFiles(): PoGuardedFiles {
  return {
    async realpath(target: string) {
      return realpath(target);
    },
    async replace({ target, bytes, expectedSha256 }: { target: string; bytes: Uint8Array; expectedSha256: string }) {
      const current = await readFile(target);
      if (sha256(current) !== expectedSha256) {
        throw new RootBoundReplaceError({ message: 'File changed.', status: 409 });
      }
      await writeFile(target, bytes);
    },
  } as unknown as PoGuardedFiles;
}

function createRecorder() {
  const recorded: CommittedAuditMutation[] = [];
  const trail: AuditTrailService = {
    async recordCommitted(input) {
      recorded.push(input);
    },
    async history() {
      return { entries: [] };
    },
  };
  return { recorded, trail };
}

describe('po-author document API audit instrumentation', () => {
  const temps: string[] = [];

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('records committed workspace file saves once and ignores stale conflicts', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'po-author-audit-')));
    temps.push(dir);
    const file = path.join(dir, 'draft.md');
    await writeFile(file, 'hello', 'utf8');

    const { recorded, trail } = createRecorder();
    const app = createAuthorDocumentApi({
      cwd: dir,
      path,
      guardedFiles: createGuardedFiles(),
      auditTrail: () => trail,
    });

    // Stale expected sha256 must fail with 409 and record nothing.
    const conflict = await app.request('/file?path=draft.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': '0'.repeat(64) },
      body: 'updated',
    });
    expect(conflict.status).toBe(409);
    expect(recorded).toHaveLength(0);

    // Valid expected sha256 commits and records once.
    const saved = await app.request('/file?path=draft.md', {
      method: 'PUT',
      headers: {
        'X-Expected-SHA256': sha256('hello'),
        [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
        [PO_API_CALLER_DEVICE_ID_HEADER]: 'device-1',
        [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
        [PO_API_CALLER_ACCESS_HEADER]: 'owner',
      },
      body: 'updated',
    });
    expect(saved.status).toBe(204);
    expect(await readFile(file, 'utf8')).toBe('updated');
    const repeated = await app.request('/file?path=draft.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': sha256('updated') },
      body: 'updated',
    });
    expect(repeated.status).toBe(204);
    expect(repeated.headers.get('X-File-SHA256')).toBe(sha256('updated'));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      action: 'update',
      producer: 'po-author',
      revisionRef: sha256('updated').slice(0, 16),
      caller: { locality: 'remote', deviceId: 'device-1', stepUp: 'verified', access: 'owner' },
    });
    expect(recorded[0]!.resource.kind).toBe('file');
    expect(recorded[0]!.resource.path).toBe(file);
  });

  it('records committed space saves once with space.file resource', async () => {
    const { recorded, trail } = createRecorder();
    const space = {
      resolveForSession: vi.fn(async () => ({
        location: { root: '/tmp/space-1' },
        info: { id: 'personal', label: 'Personal', capabilities: { writeFiles: true } },
      })),
      writeFile: vi.fn(async () => ({ path: 'doc.md', sha256: 'b'.repeat(64), size: 7 })),
    } as unknown as PoSpaceService;
    const app = createAuthorDocumentApi({ path, space, sessionId: 'sess-1', auditTrail: () => trail });

    const saved = await app.request('/file?path=space:personal/doc.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': 'a'.repeat(64) },
      body: 'updated',
    });
    expect(saved.status).toBe(204);
    const repeated = await app.request('/file?path=space:personal/doc.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': 'b'.repeat(64) },
      body: 'updated',
    });
    expect(repeated.status).toBe(204);
    expect(repeated.headers.get('X-File-SHA256')).toBe('b'.repeat(64));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      resource: { kind: 'space.file', space: 'personal', id: 'doc.md' },
      action: 'update',
      producer: 'po-author',
      revisionRef: 'b'.repeat(16),
      caller: null,
    });
  });

  it('preserves committed save when audit recording rejects', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'po-author-audit-fail-')));
    temps.push(dir);
    const file = path.join(dir, 'draft.md');
    await writeFile(file, 'hello', 'utf8');

    const trail: AuditTrailService = {
      async recordCommitted() {
        throw new Error('audit store unavailable');
      },
      async history() {
        return { entries: [] };
      },
    };
    const app = createAuthorDocumentApi({
      cwd: dir,
      path,
      guardedFiles: createGuardedFiles(),
      auditTrail: () => trail,
    });

    const saved = await app.request('/file?path=draft.md', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': sha256('hello') },
      body: 'updated',
    });
    expect(saved.status).toBe(204);
    expect(await readFile(file, 'utf8')).toBe('updated');
  });
});
