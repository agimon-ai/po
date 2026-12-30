import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AuditTrailService, CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFileEditsApi } from '../src/services/fileEditsApi';
import { createFileEditStorage } from '../src/services/fileEditStorage';
import { hashOf } from '../src/services/fileEditsViews';
import { routes } from '../src/types/apiRoutes';

const nodePlatform = createNodePlatform();
const nativePath = nodePlatform.path;
const nodeEnv = nodePlatform.env(process.cwd());

describe('po-file-edit HTTP API audit producer', () => {
  let root: string;
  let filePath: string;
  const storage = createFileEditStorage(nativePath, nodeEnv, undefined, {
    shell: nodeEnv,
    guardedFiles: nodePlatform.guardedFiles,
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'po-file-edit-http-audit-'));
    filePath = join(root, 'doc.txt');
    await writeFile(filePath, 'initial\n', 'utf8');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeApp(audit?: AuditTrailService) {
    const timeline = {
      initialize() {},
      append: async () => {},
      clear: async () => {},
      versions: async (target: string) =>
        target === filePath
          ? [{ version: 2 as const, path: filePath, tool: 'write', at: 1, origin: 'tool' as const }]
          : [],
    };
    return createFileEditsApi({
      cwd: root,
      storage,
      timeline: timeline as never,
      ...(audit ? { audit: () => audit } : {}),
    });
  }

  it('records saved HTTP outcome with null caller for unverified requests', async () => {
    const recorded: CommittedAuditMutation[] = [];
    const audit: AuditTrailService = {
      recordCommitted: vi.fn(async (input) => {
        recorded.push(input);
      }),
      history: vi.fn(),
    };
    const app = makeApp(audit);
    const expectedHash = hashOf('initial\n');

    const res = await app.request(`http://localhost${routes.save.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'doc.txt', content: 'updated\n', expectedHash }),
    });

    expect(res.status).toBe(200);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      resource: { kind: 'file', path: filePath },
      action: 'update',
      producer: 'po-file-edit:http',
      caller: null,
      revisionRef: hashOf('updated\n'),
    });
  });

  it('skips unchanged saves and never embeds the host path in a persisted mutation key', async () => {
    const recordCommitted = vi.fn<AuditTrailService['recordCommitted']>();
    const app = makeApp({ recordCommitted, history: vi.fn() });
    let expectedHash = hashOf('initial\n');
    for (const content of ['initial\n', 'next', 'initial\n', 'next']) {
      const response = await app.request(`http://localhost${routes.save.path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'doc.txt', content, expectedHash }),
      });
      expect(response.status).toBe(200);
      expectedHash = hashOf(content);
    }
    const keys = recordCommitted.mock.calls.map(([input]) => input.mutationKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(JSON.stringify(keys)).not.toContain(root);
  });

  it('does not record stale HTTP saves', async () => {
    const recordCommitted = vi.fn();
    const app = makeApp({ recordCommitted, history: vi.fn() });

    const res = await app.request(`http://localhost${routes.save.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'doc.txt', content: 'updated\n', expectedHash: 'stale-hash' }),
    });

    expect(res.status).toBe(409);
    expect(recordCommitted).not.toHaveBeenCalled();
  });

  it('records removed HTTP outcome and still returns 204 if audit throws', async () => {
    const recordCommitted = vi.fn<AuditTrailService['recordCommitted']>(async () => {
      throw new Error('audit down');
    });
    const app = makeApp({ recordCommitted, history: vi.fn() });

    const res = await app.request(`http://localhost${routes.remove.path}?path=${encodeURIComponent('doc.txt')}`, {
      method: 'DELETE',
    });

    expect(res.status).toBe(204);
    expect(recordCommitted).toHaveBeenCalledTimes(1);
    expect(recordCommitted.mock.calls[0]?.[0]).toMatchObject({
      resource: { kind: 'file', path: filePath },
      action: 'delete',
      producer: 'po-file-edit:http',
      caller: null,
    });
  });
});
