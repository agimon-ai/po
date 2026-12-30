import path from 'node:path';

import type { PoSpaceService } from '@agimon-ai/po-core/platform';
import type { AuditTrailService, CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { moveArtifactToSpace } from '../src/services/artifactsApi';
import { createArtifactAuditProviders } from '../src/services/auditResource';
import { testPath } from './testPath';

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

describe('po-artifact audit resource providers', () => {
  const sessionId = 'session_123';
  const sessionDir = path.resolve('/tmp/po-test-artifacts/session_123');
  const hostDir = path.resolve('/tmp/po-test-artifacts/host');
  const env = {
    PO_SESSION_ARTIFACT_DIR: sessionDir,
    PO_HOST_ARTIFACTS_DIR: hostDir,
  };

  it('canonicalizes session artifacts from direct refs, prefixes, and absolute paths', async () => {
    const { artifactFile } = createArtifactAuditProviders(testPath, {
      sessionId,
      environment: env,
      workflowVisible: (rel) => !rel.startsWith('workflows/'),
    });

    expect(await artifactFile.canonicalize({ kind: 'artifact.file', id: 'docs/report.md' })).toEqual({
      kind: 'artifact.file',
      scope: sessionId,
      id: 'docs/report.md',
    });
    expect(await artifactFile.canonicalize({ kind: 'file', path: 'artifact:docs/report.md' })).toEqual({
      kind: 'artifact.file',
      scope: sessionId,
      id: 'docs/report.md',
    });
    expect(await artifactFile.canonicalize({ kind: 'file', path: '@artifact:docs/report.md' })).toEqual({
      kind: 'artifact.file',
      scope: sessionId,
      id: 'docs/report.md',
    });
    expect(await artifactFile.canonicalize({ kind: 'file', path: path.join(sessionDir, 'docs', 'report.md') })).toEqual(
      {
        kind: 'artifact.file',
        scope: sessionId,
        id: 'docs/report.md',
      },
    );
  });

  it('rejects host prefixes, traversal, out-of-root paths, and unauthorized session scopes', async () => {
    const { artifactFile } = createArtifactAuditProviders(testPath, {
      sessionId,
      environment: env,
      linked: async () => [{ id: 'child_1', name: 'Child', root: '/tmp/child_1' }],
    });

    expect(await artifactFile.canonicalize({ kind: 'file', path: '@artifact:host/shared.md' })).toBeUndefined();
    expect(await artifactFile.canonicalize({ kind: 'file', path: 'artifact:host/shared.md' })).toBeUndefined();
    expect(await artifactFile.canonicalize({ kind: 'file', path: 'artifact:../escape.md' })).toBeUndefined();
    expect(await artifactFile.canonicalize({ kind: 'artifact.file', id: 'a/../b.md' })).toBeUndefined();
    expect(await artifactFile.canonicalize({ kind: 'artifact.file', id: 'a\\b.md' })).toBeUndefined();
    expect(await artifactFile.canonicalize({ kind: 'file', path: path.join(hostDir, 'other.md') })).toBeUndefined();
    expect(
      await artifactFile.canonicalize({ kind: 'artifact.file', scope: 'other_session', id: 'secret.md' }),
    ).toBeUndefined();
    expect(await artifactFile.canonicalize({ kind: 'artifact.file', scope: 'child_1', id: 'notes.md' })).toEqual({
      kind: 'artifact.file',
      scope: 'child_1',
      id: 'notes.md',
    });
  });

  it('enforces workflow visibility and link authorization on canRead', async () => {
    const { artifactFile } = createArtifactAuditProviders(testPath, {
      sessionId,
      environment: env,
      workflowVisible: (rel) => !rel.startsWith('workflows/'),
      linked: async () => [{ id: 'child_1', name: 'Child', root: '/tmp/child_1' }],
    });

    expect(await artifactFile.canRead({ kind: 'artifact.file', scope: sessionId, id: 'notes.md' })).toBe(true);
    expect(await artifactFile.canRead({ kind: 'artifact.file', scope: sessionId, id: 'workflows/run.json' })).toBe(
      false,
    );
    expect(await artifactFile.canRead({ kind: 'artifact.file', scope: 'child_1', id: 'notes.md' })).toBe(true);
    expect(await artifactFile.canRead({ kind: 'artifact.file', scope: 'stranger', id: 'notes.md' })).toBe(false);
    expect(await artifactFile.canRead({ kind: 'artifact.file', scope: sessionId, id: '../escape.md' })).toBe(false);
  });

  it('canonicalizes and checks host artifacts cleanly', async () => {
    const { hostArtifact } = createArtifactAuditProviders(testPath, {
      sessionId,
      environment: env,
    });

    expect(await hostArtifact.canonicalize({ kind: 'host.artifact', id: 'templates/a.md' })).toEqual({
      kind: 'host.artifact',
      scope: 'host',
      id: 'templates/a.md',
    });
    expect(await hostArtifact.canonicalize({ kind: 'file', path: '@artifact:host/templates/a.md' })).toEqual({
      kind: 'host.artifact',
      scope: 'host',
      id: 'templates/a.md',
    });
    expect(await hostArtifact.canonicalize({ kind: 'file', path: path.join(hostDir, 'templates', 'a.md') })).toEqual({
      kind: 'host.artifact',
      scope: 'host',
      id: 'templates/a.md',
    });
    expect(await hostArtifact.canonicalize({ kind: 'file', path: path.join(sessionDir, 'local.md') })).toBeUndefined();
    expect(await hostArtifact.canonicalize({ kind: 'file', path: '@artifact:host/../secret.md' })).toBeUndefined();
    expect(await hostArtifact.canRead({ kind: 'host.artifact', scope: 'host', id: 'templates/a.md' })).toBe(true);
    expect(await hostArtifact.canRead({ kind: 'host.artifact', scope: 'other', id: 'templates/a.md' })).toBe(false);
    expect(await hostArtifact.canRead({ kind: 'host.artifact', scope: 'host', id: '../secret.md' })).toBe(false);
  });
});

describe('moveArtifactToSpace audit instrumentation', () => {
  const storage = { workflowVisible: () => true };

  it('records move with previousResource and explicit mutationKey on full move', async () => {
    const { recorded, trail } = createRecorder();
    const space = {
      moveIn: vi.fn(async () => ({ path: 'report.md', reference: '@space:personal/report.md' })),
    } as unknown as PoSpaceService;

    const result = await moveArtifactToSpace(
      '/tmp/session',
      storage,
      space,
      'report.md',
      undefined,
      'personal',
      {},
      {
        trail,
        sessionId: 'sess-1',
        mutationKey: 'mut-move-1',
        caller: null,
      },
    );

    expect(result).toEqual({ path: 'report.md', reference: '@space:personal/report.md' });
    expect(recorded).toEqual([
      {
        resource: { kind: 'space.file', space: 'personal', id: 'report.md' },
        previousResource: { kind: 'artifact.file', scope: 'sess-1', id: 'report.md' },
        action: 'move',
        producer: 'po-artifact',
        mutationKey: 'mut-move-1',
        caller: null,
      },
    ]);
  });

  it('records copy when moveIn returns partial', async () => {
    const { recorded, trail } = createRecorder();
    const space = {
      moveIn: vi.fn(async () => ({
        path: 'report.md',
        reference: '@space:team/report.md',
        partial: 'Source could not be removed.',
      })),
    } as unknown as PoSpaceService;

    await moveArtifactToSpace(
      '/tmp/session',
      storage,
      space,
      'report.md',
      undefined,
      'team',
      {},
      {
        trail,
        sessionId: 'sess-1',
      },
    );

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.action).toBe('copy');
    expect(recorded[0]!.resource).toEqual({ kind: 'space.file', space: 'team', id: 'report.md' });
    expect(recorded[0]!.previousResource).toEqual({ kind: 'artifact.file', scope: 'sess-1', id: 'report.md' });
    expect(recorded[0]!.caller).toBeUndefined();
    expect(recorded[0]!.mutationKey).toBeTruthy();
  });

  it('records nothing when move fails or space is unavailable', async () => {
    const { recorded, trail } = createRecorder();
    const failingSpace = {
      moveIn: vi.fn(async () => {
        throw new Error('disk full');
      }),
    } as unknown as PoSpaceService;

    await expect(
      moveArtifactToSpace('/tmp/session', storage, failingSpace, 'report.md', undefined, 'personal', {}, { trail }),
    ).rejects.toThrow('disk full');
    await expect(
      moveArtifactToSpace('/tmp/session', storage, undefined, 'report.md', undefined, 'personal', {}, { trail }),
    ).rejects.toThrow();

    expect(recorded).toHaveLength(0);
  });

  it('preserves committed move when audit recording rejects', async () => {
    const trail: AuditTrailService = {
      async recordCommitted() {
        throw new Error('audit store unavailable');
      },
      async history() {
        return { entries: [] };
      },
    };
    const space = {
      moveIn: vi.fn(async () => ({ path: 'report.md', reference: '@space:personal/report.md' })),
    } as unknown as PoSpaceService;

    await expect(
      moveArtifactToSpace('/tmp/session', storage, space, 'report.md', undefined, 'personal', {}, { trail }),
    ).resolves.toEqual({ path: 'report.md', reference: '@space:personal/report.md' });
  });
});
