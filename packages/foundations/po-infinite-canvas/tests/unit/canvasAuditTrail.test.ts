import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';
import { PO_SESSION_TEMP_DIR, type PoPageCaptureService } from '@agimon-ai/po-core/platform';
import type { AuditTrailService, CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCanvasApi } from '../../src/extensions/workspaces/sessions/(backend)/api/infinite-canvas/_lib/canvasApi';
import { createCanvasNamespace } from '../../src/services/canvasNamespace';
import { createCanvasOperations } from '../../src/services/canvasService';
import { routes } from '../../src/types/apiRoutes';
import { board, canvasFixture, SESSION_ID, statusOf } from '../helpers/canvasFixture';

const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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

function makeCapture(): PoPageCaptureService {
  return {
    abiVersion: 1,
    captureHtml: async () => ({ png: ONE_PIXEL_PNG, width: 100, height: 100 }),
  };
}

describe('canvas audit trail instrumentation', () => {
  let fixture: Awaited<ReturnType<typeof canvasFixture>>;

  beforeEach(async () => {
    fixture = await canvasFixture();
  });

  afterEach(async () => {
    await fixture.dispose();
  });

  it('records create, newBoard, write, and reply with assistant attribution and skips 409 conflicts', async () => {
    const audit = makeAudit();
    const ops = createCanvasOperations({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      auditTrail: () => audit.service,
    });

    const created = await ops.service.create('boards/main.canvas.json', {
      version: 1,
      title: 'Main',
      nodes: [{ id: 'n1', type: 'note', position: { x: 0, y: 0 }, text: 'Hi' }],
      edges: [],
      comments: [
        {
          id: 'c1',
          anchor: { kind: 'node', nodeId: 'n1' },
          status: 'open',
          messages: [{ author: 'person', body: 'Question?', createdAt: '2026-01-01T00:00:00.000Z' }],
        },
      ],
    });
    expect(audit.recorded).toHaveLength(1);
    expect(audit.recorded[0]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.workspace, 'boards/main.canvas.json') },
      action: 'create',
      producer: 'po-infinite-canvas',
      revisionRef: created.sha256,
    });
    expect('caller' in audit.recorded[0]!).toBe(false);
    expect(typeof audit.recorded[0]!.mutationKey).toBe('string');

    // newBoard collides on 'board.canvas.json' when run twice; records only the winning file each time.
    const firstNew = await ops.service.newBoard('Plan');
    const secondNew = await ops.service.newBoard('Plan');
    expect(firstNew.path).toBe('artifact:canvas/plan.canvas.json');
    expect(secondNew.path).toBe('artifact:canvas/plan-2.canvas.json');
    expect(audit.recorded).toHaveLength(3);
    expect(audit.recorded[1]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.artifacts, 'canvas/plan.canvas.json') },
      action: 'create',
      revisionRef: firstNew.sha256,
    });
    expect(audit.recorded[2]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.artifacts, 'canvas/plan-2.canvas.json') },
      action: 'create',
      revisionRef: secondNew.sha256,
    });

    // Stale SHA-256 optimistic concurrency conflict must record nothing.
    expect(await statusOf(ops.service.write('boards/main.canvas.json', board('Stale'), '0'.repeat(64)))).toBe(409);
    expect(audit.recorded).toHaveLength(3);

    // Valid write records update.
    const updated = await ops.service.write('boards/main.canvas.json', board('Updated'), created.sha256);
    expect(audit.recorded).toHaveLength(4);
    expect(audit.recorded[3]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.workspace, 'boards/main.canvas.json') },
      action: 'update',
      revisionRef: updated.sha256,
    });
    expect('caller' in audit.recorded[3]!).toBe(false);
    expect(await ops.service.write('boards/main.canvas.json', board('Updated'), updated.sha256)).toEqual(updated);
    expect(audit.recorded).toHaveLength(4);

    // Namespace reply delegates to service.write and records one update.
    const withComment = await ops.service.create('boards/commented.canvas.json', {
      version: 1,
      title: 'Commented',
      nodes: [{ id: 'n1', type: 'note', position: { x: 0, y: 0 }, text: 'Hi' }],
      edges: [],
      comments: [
        {
          id: 't1',
          anchor: { kind: 'node', nodeId: 'n1' },
          status: 'open',
          messages: [{ author: 'person', body: 'Why?', createdAt: '2026-01-01T00:00:00.000Z' }],
        },
      ],
    });
    const namespace = createCanvasNamespace({
      sessionId: SESSION_ID,
      service: ops.service,
      assertAvailable: () => undefined,
    });
    const bound = namespace.bind({
      sessionId: SESSION_ID,
      signal: new AbortController().signal,
      onDispose: () => undefined,
      caller: 'main',
    });
    const members = bound as {
      reply(input: {
        path: string;
        threadId: string;
        body: string;
        expectedSha256?: string;
      }): Promise<{ sha256: string }>;
    };
    const replied = await members.reply({
      path: 'boards/commented.canvas.json',
      threadId: 't1',
      body: 'Because it is cleaner.',
      expectedSha256: withComment.sha256,
    });

    expect(audit.recorded).toHaveLength(6);
    expect(audit.recorded[5]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.workspace, 'boards/commented.canvas.json') },
      action: 'update',
      revisionRef: replied.sha256,
    });
  });

  it('records persisted non-temporary exportImage saves and skips preview-only or temporary exports', async () => {
    const audit = makeAudit();
    const ops = createCanvasOperations({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      capture: () => makeCapture(),
      auditTrail: () => audit.service,
    });

    await ops.service.create('boards/export.canvas.json', board('Export'));
    audit.recorded.length = 0;

    // Preview-only export (no outputPath) records nothing.
    await ops.service.exportImage({ path: 'boards/export.canvas.json' });
    expect(audit.recorded).toHaveLength(0);

    // Persisted artifact PNG export records create.
    await ops.service.exportImage({ path: 'boards/export.canvas.json', outputPath: 'artifact:exports/board.png' });
    expect(audit.recorded).toHaveLength(1);
    expect(audit.recorded[0]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.artifacts, 'exports/board.png') },
      action: 'create',
      producer: 'po-infinite-canvas',
    });

    await ops.service.exportImage({
      path: 'boards/export.canvas.json',
      outputPath: 'artifact:exports/board.png',
      overwrite: true,
    });
    expect(audit.recorded).toHaveLength(1);
    await writeFile(path.join(fixture.artifacts, 'exports/board.png'), 'different');
    await ops.service.exportImage({
      path: 'boards/export.canvas.json',
      outputPath: 'artifact:exports/board.png',
      overwrite: true,
    });
    expect(audit.recorded).toHaveLength(2);
    expect(audit.recorded[1]).toMatchObject({
      resource: { kind: 'file', path: path.join(fixture.artifacts, 'exports/board.png') },
      action: 'update',
      producer: 'po-infinite-canvas',
    });
  });

  it('excludes temporary boards and temporary exports', async () => {
    const tempDir = path.join(fixture.base, 'tmp');
    await mkdir(tempDir);
    const audit = makeAudit();
    const ops = createCanvasOperations({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: {
        ...fixture.files,
        environment: { ...fixture.files.environment, [PO_SESSION_TEMP_DIR]: tempDir },
      },
      author: () => undefined,
      capture: () => makeCapture(),
      auditTrail: () => audit.service,
    });

    const created = await ops.service.create('temporary:scratch.canvas.json', board('Scratch'));
    await ops.service.write('temporary:scratch.canvas.json', board('Scratch 2'), created.sha256);
    await ops.service.exportImage({
      path: 'temporary:scratch.canvas.json',
      outputPath: 'temporary:exports/scratch.png',
    });
    expect(audit.recorded).toHaveLength(0);
  });

  it('attributes HTTP saves using poApiCallerFrom(headers) ?? null and ignores failed HTTP requests', async () => {
    const audit = makeAudit();
    const ops = createCanvasOperations({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files: fixture.files,
      author: () => undefined,
      auditTrail: () => audit.service,
    });
    const app = createCanvasApi(ops.service, ops);

    // Unverified HTTP create -> caller: null
    const res1 = await app.request(routes.create.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'boards/http.canvas.json', document: board('HTTP') }),
    });
    expect(res1.status).toBe(200);
    const created = (await res1.json()) as { sha256: string };
    expect(audit.recorded).toHaveLength(1);
    expect(audit.recorded[0]).toMatchObject({
      action: 'create',
      caller: null,
      revisionRef: created.sha256,
    });

    // Verified HTTP write -> decoded PoApiCaller
    const res2 = await app.request(routes.write.path, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
        [PO_API_CALLER_DEVICE_ID_HEADER]: 'device-1',
        [PO_API_CALLER_STEP_UP_HEADER]: 'verified',
        [PO_API_CALLER_ACCESS_HEADER]: 'owner',
      },
      body: JSON.stringify({
        path: 'boards/http.canvas.json',
        document: board('HTTP 2'),
        expectedSha256: created.sha256,
      }),
    });
    expect(res2.status).toBe(200);
    expect(audit.recorded).toHaveLength(2);
    expect(audit.recorded[1]).toMatchObject({
      action: 'update',
      caller: { locality: 'remote', deviceId: 'device-1', stepUp: 'verified', access: 'owner' },
    });

    // Conflicting HTTP write -> 409 and no audit entry
    const res3 = await app.request(routes.write.path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: 'boards/http.canvas.json',
        document: board('HTTP 3'),
        expectedSha256: created.sha256,
      }),
    });
    expect(res3.status).toBe(409);
    expect(audit.recorded).toHaveLength(2);

    // HTTP newBoard without caller headers -> caller: null
    const res4 = await app.request(routes.newBoard.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'From HTTP' }),
    });
    expect(res4.status).toBe(200);
    expect(audit.recorded).toHaveLength(3);
    expect(audit.recorded[2]).toMatchObject({
      action: 'create',
      caller: null,
    });
  });

  it('preserves committed saves when audit recording fails and logs a warning', async () => {
    const warn = vi.fn();
    const ops = createCanvasOperations({
      invocation: { runExit: Effect.runPromiseExit },
      logger: { warn },
      files: fixture.files,
      author: () => undefined,
      auditTrail: () => ({
        recordCommitted: async () => {
          throw new Error('audit store unavailable');
        },
        history: async () => ({ entries: [] }),
      }),
    });

    const created = await ops.service.create('boards/resilient.canvas.json', board('Resilient'));
    expect(created.path).toBe('boards/resilient.canvas.json');
    expect(warn).toHaveBeenCalledWith('Canvas audit trail recording failed.', expect.any(Error));
  });
});
