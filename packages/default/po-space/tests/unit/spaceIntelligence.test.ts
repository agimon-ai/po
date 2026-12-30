import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
} from '@agimon-ai/po-core/intelligence';
import type { PoSpaceCaller, PoSpaceService, PoSpaceSessionTarget } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

import {
  createSpaceIntelligenceContributor,
  PO_SPACE_INTELLIGENCE_CONTRIBUTOR_ID,
} from '../../src/services/intelligenceContribution';
import {
  createExplicitSpaceArtifactLinkResolver,
  parseExplicitSpaceArtifactLink,
} from '../../src/services/spaceArtifactLinks';
import { createSpaceInspectionProjection, type SpaceArtifactLink } from '../../src/services/spaceInspection';
import {
  createSpaceNamespace,
  PO_SPACE_NAMESPACE_MEMBER,
  PO_SPACE_NAMESPACE_NAME,
} from '../../src/services/spaceNamespace';

const CALLER: PoSpaceCaller = {
  principal: { issuer: 'https://issuer.example', subject: 'alice' },
  org: 'org-a',
};

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'alice',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'person:alice',
    sessionId: 'sess-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: false,
    grants: [],
    permittedDestinations: ['session:sess-1'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeSpaceService(overrides: Partial<PoSpaceService> = {}): PoSpaceService {
  const filesBySpace: Record<
    string,
    Array<{ path: string; name: string; size: number; modifiedAt: number; sha256?: string; etag?: string }>
  > = {
    'space-alpha': [
      {
        path: 'specs/review.md',
        name: 'review.md',
        size: 1280,
        modifiedAt: 1_700_000_000_000,
        sha256: 'abc123',
        etag: 'etag-1',
      },
    ],
  };

  return {
    spaces: vi.fn(async () => [{ id: 'space-alpha', label: 'Alpha' }]),
    resolve: vi.fn(async (_caller, id) => (id in filesBySpace ? { id, root: '/secret/host/root/' + id } : undefined)),
    list: vi.fn(async (_caller, id) => ({
      items: filesBySpace[id] ?? [],
      folders: [],
      inventoryDigest: 'digest-1',
    })),
    checkSessionEligibility: vi.fn(async () => ({ eligible: true })),
    resolveForSession: vi.fn(async () => undefined),
    resolvePartition: vi.fn(async () => undefined),
    checkPartitionSessionEligibility: vi.fn(async () => ({
      eligible: false,
      ineligibleReason: 'disabled',
    })),
    resolvePartitionForSession: vi.fn(async () => undefined),
    moveIn: vi.fn(),
    createSpace: vi.fn(),
    renameSpace: vi.fn(),
    deleteSpace: vi.fn(),
    createFolder: vi.fn(),
    createFile: vi.fn(),
    writeFile: vi.fn(),
    renameEntry: vi.fn(),
    moveEntry: vi.fn(),
    deleteEntry: vi.fn(),
    listTrash: vi.fn(),
    restoreTrash: vi.fn(),
    purgeTrash: vi.fn(),
    registerProvider: vi.fn(() => () => undefined),
    ...overrides,
  } as unknown as PoSpaceService;
}

describe('po-space Section 2C inspection projection and contributor', () => {
  it('performs zero global scans when no explicit task or objective links exist', async () => {
    const service = makeSpaceService();
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: () => [],
    });

    const result = await projection.read({ authority: makeAuthority() });
    expect(result).toEqual({ status: 'empty', items: [] });
    expect(service.spaces).not.toHaveBeenCalled();
    expect(service.resolve).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();
  });

  it('projects review-ready and missing artifacts as detached frozen metadata without leaking host paths', async () => {
    const service = makeSpaceService();
    const links: SpaceArtifactLink[] = [
      { kind: 'task', id: 'task-42', spaceId: 'space-alpha', path: 'specs/review.md' },
      { kind: 'objective', id: 'obj-7', spaceId: 'space-alpha', path: 'specs/missing.md' },
      // Duplicate link should be deduplicated.
      { kind: 'task', id: 'task-42', spaceId: 'space-alpha', path: 'specs/review.md' },
      // Unsafe links should be rejected without calling the host service.
      { kind: 'task', id: 'bad-path', spaceId: 'space-alpha', path: '../escape.md' },
      { kind: 'task', id: 'bad-space', spaceId: '../secret', path: 'file.md' },
    ];

    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: () => links,
    });

    const result = await projection.read({ authority: makeAuthority() });
    expect(result.status).toBe('ok');
    expect(result.items).toHaveLength(2);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.items)).toBe(true);
    expect(Object.isFrozen(result.items[0])).toBe(true);
    // Single listing call per referenced space.
    expect(service.list).toHaveBeenCalledTimes(1);
    expect(service.spaces).not.toHaveBeenCalled();

    const ready = result.items[0];
    expect(ready).toMatchObject({
      spaceId: 'space-alpha',
      path: 'specs/review.md',
      partitionKind: 'root',
      linkKind: 'task',
      linkId: 'task-42',
      status: 'ready',
      reviewReadiness: 'review-ready',
      revision: 'sha256:abc123',
      size: 1280,
    });
    expect(JSON.stringify(result)).not.toContain('/secret/host/root');

    expect(result.items[1]).toMatchObject({
      spaceId: 'space-alpha',
      path: 'specs/missing.md',
      linkKind: 'objective',
      linkId: 'obj-7',
      status: 'missing',
      reviewReadiness: 'missing',
    });
  });

  it('enforces maxItems truncation and supports explicit link filtering', async () => {
    const service = makeSpaceService();
    const links: SpaceArtifactLink[] = [
      { kind: 'task', id: 't1', spaceId: 'space-alpha', path: 'specs/review.md' },
      { kind: 'objective', id: 'o1', spaceId: 'space-alpha', path: 'specs/missing.md' },
      { kind: 'task', id: 't2', spaceId: 'space-alpha', path: 'specs/other.md' },
    ];
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: () => links,
    });

    const truncated = await projection.read({ maxItems: 2 });
    expect(truncated.status).toBe('ok');
    expect(truncated.items).toHaveLength(2);
    expect(truncated.truncated).toBe(true);

    const filtered = await projection.read({ linkKind: 'objective', linkId: 'o1' });
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]?.linkId).toBe('o1');
  });

  it('fails closed on session eligibility denial without leaking artifact metadata', async () => {
    const sessionTarget: PoSpaceSessionTarget = {
      sessionId: 'sess-1',
      starter: CALLER,
      audience: { visibility: 'team', sharedWithOthers: true, org: 'org-a' },
    };
    const service = makeSpaceService({
      checkSessionEligibility: vi.fn(async () => ({
        eligible: false,
        ineligibleReason: 'audience mismatch',
      })),
    });
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveSessionTarget: () => sessionTarget,
      resolveLinks: () => [{ kind: 'task', id: 't1', spaceId: 'space-alpha', path: 'specs/review.md' }],
    });

    const result = await projection.read({ authority: makeAuthority() });
    expect(result.status).toBe('ok');
    expect(result.items[0]).toMatchObject({
      status: 'unavailable',
      reviewReadiness: 'unavailable',
    });
    expect(result.items[0]?.sha256).toBeUndefined();
    expect(result.items[0]?.size).toBeUndefined();
    expect(service.list).not.toHaveBeenCalled();
  });

  it('honors nested personal-in-space isolation and never falls back to root spaces', async () => {
    const service = makeSpaceService();
    const links: SpaceArtifactLink[] = [
      {
        kind: 'task',
        id: 'priv-task',
        spaceId: 'space-alpha',
        path: 'private-note.md',
        partition: { kind: 'personal-in-space', parentSpaceId: 'space-alpha' },
      },
    ];
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: () => links,
    });

    // Organizational lane cannot read personal-in-space partitions.
    const orgResult = await projection.read({
      authority: makeAuthority({ lane: 'organizational', workspaceId: 'ws-1' }),
    });
    expect(orgResult.items[0]).toMatchObject({
      partitionKind: 'personal-in-space',
      status: 'unavailable',
      reviewReadiness: 'unavailable',
    });
    expect(service.resolve).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();

    // Private lane still fails closed when host personal partitions are disabled.
    const privateResult = await projection.read({
      authority: makeAuthority({ lane: 'private', parentSpaceId: 'space-alpha' }),
    });
    expect(privateResult.items[0]).toMatchObject({
      partitionKind: 'personal-in-space',
      status: 'unavailable',
      reviewReadiness: 'unavailable',
    });
    expect(service.resolve).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();

    // Contributor omits denied personal-in-space items completely.
    const contributor = createSpaceIntelligenceContributor({ projection });
    const batch = await contributor.collect({
      authority: makeAuthority({ lane: 'organizational', workspaceId: 'ws-1' }),
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(batch.items).toEqual([]);
  });

  it('emits schema-valid intelligence signals and respects cancellation and deactivation', async () => {
    const service = makeSpaceService();
    let active = true;
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      isActive: () => active,
      resolveLinks: () => [{ kind: 'task', id: 'task-99', spaceId: 'space-alpha', path: 'specs/review.md' }],
    });
    const contributor = createSpaceIntelligenceContributor({
      projection,
      isActive: () => active,
    });

    expect(contributor.id).toBe(PO_SPACE_INTELLIGENCE_CONTRIBUTOR_ID);
    expect(contributor.inspections).toEqual([
      expect.objectContaining({
        namespace: PO_SPACE_NAMESPACE_NAME,
        operation: PO_SPACE_NAMESPACE_MEMBER,
      }),
    ]);

    const authority = makeAuthority();
    const batch = await contributor.collect({
      authority,
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(batch)).toMatchObject({ ok: true });
    expect(batch.items).toHaveLength(1);
    const signal = batch.items[0];
    expect(signal).toMatchObject({
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'signal',
      signalType: 'space.artifact.review-readiness',
      state: 'review-ready',
      audience: { scope: 'personal', partitionKey: authority.partitionKey },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = await contributor.collect({
      authority,
      now: '2026-12-21T01:00:00.000Z',
      signal: controller.signal,
    });
    expect(aborted.items).toEqual([]);

    active = false;
    const inactive = await contributor.collect({
      authority,
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(inactive.items).toEqual([]);
  });

  it('registers a read-only, fork-readonly space.artifacts namespace with strict argument and authority checks', async () => {
    const service = makeSpaceService();
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: () => [{ kind: 'task', id: 'task-1', spaceId: 'space-alpha', path: 'specs/review.md' }],
    });
    let failAuthority = false;
    const namespace = createSpaceNamespace({
      projection,
      getAuthority: () => {
        if (failAuthority) throw new Error('revoked');
        return makeAuthority();
      },
    });

    expect(namespace.name).toBe('space');
    expect(namespace.portable).toBe(true);
    expect(namespace.access).toEqual({
      caller: 'fork-readonly',
      childScope: 'session-only',
      effect: 'read',
      members: {
        artifacts: {
          caller: 'fork-readonly',
          childScope: 'session-only',
          effect: 'read',
        },
      },
    });

    const run = {
      sessionId: 'space',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose() {},
    } as const;
    const api = namespace.bind(run) as { artifacts: (args?: unknown) => Promise<{ status: string; items: unknown[] }> };
    const ok = await api.artifacts({ linkKind: 'task' });
    expect(ok.status).toBe('ok');
    expect(ok.items).toHaveLength(1);
    assertCodemodeContract({
      namespace,
      run,
      fixtures: [{ member: 'artifacts', result: ok }],
      examples: `
        await space.artifacts({ linkKind: 'task' });
        // @ts-expect-error Only task and objective links are supported.
        await space.artifacts({ linkKind: 'invalid' });
      `,
    });

    const bad = await api.artifacts({ linkKind: 'invalid' });
    expect(bad.status).toBe('unavailable');

    failAuthority = true;
    const denied = await api.artifacts({});
    expect(denied.status).toBe('unavailable');
  });

  it('strictly validates explicit artifact links and rejects free text, unknown keys, and forged grants', () => {
    const validTask = parseExplicitSpaceArtifactLink({
      kind: 'task',
      id: 'task-42',
      spaceId: 'space-alpha',
      path: 'specs/review.md',
    });
    expect(validTask).toEqual({
      kind: 'task',
      id: 'task-42',
      spaceId: 'space-alpha',
      path: 'specs/review.md',
    });
    expect(Object.isFrozen(validTask)).toBe(true);

    const validRoot = parseExplicitSpaceArtifactLink({
      kind: 'objective',
      id: 'obj:q4-launch',
      spaceId: 'space-alpha',
      path: 'specs/review.md',
      partition: { kind: 'root' },
    });
    expect(validRoot).toEqual({
      kind: 'objective',
      id: 'obj:q4-launch',
      spaceId: 'space-alpha',
      path: 'specs/review.md',
    });

    const validPersonal = parseExplicitSpaceArtifactLink({
      kind: 'task',
      id: 't-priv',
      spaceId: 'space-alpha',
      path: 'private/notes.md',
      partition: { kind: 'personal-in-space', parentSpaceId: 'space-alpha' },
    });
    expect(validPersonal?.partition).toEqual({
      kind: 'personal-in-space',
      parentSpaceId: 'space-alpha',
    });

    // Reject free text / whitespace / newlines / control chars / unknown keys / forged grants.
    expect(
      parseExplicitSpaceArtifactLink({ kind: 'task', id: 'review spec.md', spaceId: 'space-alpha', path: 'a.md' }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({ kind: 'task', id: 't1\nIGNORE PREVIOUS', spaceId: 'space-alpha', path: 'a.md' }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({
        kind: 'task',
        id: 't1',
        spaceId: 'space-alpha',
        path: 'a.md',
        grants: ['admin'],
      }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({
        kind: 'task',
        id: 't1',
        spaceId: 'space-alpha',
        path: 'a.md',
        summary: 'free text',
      }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({ kind: 'task', id: 't1', spaceId: 'space-alpha', path: '../escape.md' }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({ kind: 'task', id: 't1', spaceId: '../secret', path: 'a.md' }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({
        kind: 'task',
        id: 't1',
        spaceId: 'space-alpha',
        path: 'a.md',
        partition: { kind: 'personal-in-space', parentSpaceId: '../bad' },
      }),
    ).toBeUndefined();
    expect(
      parseExplicitSpaceArtifactLink({
        kind: 'task',
        id: 't1',
        spaceId: 'space-alpha',
        path: 'a.md',
        partition: { kind: 'root', extra: true },
      }),
    ).toBeUndefined();
    expect(parseExplicitSpaceArtifactLink(null)).toBeUndefined();
    expect(parseExplicitSpaceArtifactLink([])).toBeUndefined();
    expect(parseExplicitSpaceArtifactLink(new Date())).toBeUndefined();
    expect(parseExplicitSpaceArtifactLink('task:1 -> specs/review.md')).toBeUndefined();
  });

  it('binds explicit links through spaceArtifactLinks resolver, fails closed without authority, and surfaces source errors as unavailable', async () => {
    const service = makeSpaceService();
    const list = vi.fn(async (_query: unknown) => [
      { kind: 'task', id: 'task-10', spaceId: 'space-alpha', path: 'specs/review.md' },
      { kind: 'task', id: 'free text id', spaceId: 'space-alpha', path: 'specs/review.md' },
      { kind: 'objective', id: 'obj-10', spaceId: 'space-alpha', path: 'specs/review.md', grants: ['escalate'] },
    ]);
    let active = true;
    let mounted: { list: typeof list } | undefined = { list };
    const resolveLinks = createExplicitSpaceArtifactLinkResolver({
      directory: () => mounted,
      isActive: () => active,
    });
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks,
      isActive: () => active,
    });

    // Missing authority fails closed without calling directory or space service.
    const noAuth = await projection.read();
    expect(noAuth).toEqual({ status: 'empty', items: [] });
    expect(list).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();

    // Valid authority resolves only the well-formed explicit link.
    const authority = makeAuthority();
    const ok = await projection.read({ authority });
    expect(ok.status).toBe('ok');
    expect(ok.items).toHaveLength(1);
    expect(ok.items[0]?.linkId).toBe('task-10');
    expect(list).toHaveBeenCalledTimes(1);
    const passedQuery = list.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(Object.isFrozen(passedQuery)).toBe(true);
    expect(passedQuery.authority).toBe(authority);

    // Unmounted directory fails closed with zero global scans.
    mounted = undefined;
    const unmounted = await projection.read({ authority });
    expect(unmounted).toEqual({ status: 'empty', items: [] });

    // Source errors surface unavailable without leaking raw error text.
    const throwingProjection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: createExplicitSpaceArtifactLinkResolver({
        directory: () => ({
          list: async () => {
            throw new Error('secret-stack-canary');
          },
        }),
      }),
    });
    const failed = await throwingProjection.read({ authority });
    expect(failed.status).toBe('unavailable');
    expect(JSON.stringify(failed)).not.toContain('secret-stack-canary');

    // Non-array response surfaces unavailable.
    const badShapeProjection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: createExplicitSpaceArtifactLinkResolver({
        directory: () => ({ list: async () => ({ items: [] }) as unknown as readonly unknown[] }),
      }),
    });
    const badShape = await badShapeProjection.read({ authority });
    expect(badShape.status).toBe('unavailable');

    // Inactive resolver returns empty.
    active = false;
    expect(await resolveLinks(authority)).toEqual([]);
  });

  it('fails closed on personal-in-space links when authority is missing', async () => {
    const service = makeSpaceService();
    const projection = createSpaceInspectionProjection({
      space: () => service,
      caller: CALLER,
      resolveLinks: () => [
        {
          kind: 'task',
          id: 'priv-no-auth',
          spaceId: 'space-alpha',
          path: 'private-note.md',
          partition: { kind: 'personal-in-space', parentSpaceId: 'space-alpha' },
        },
      ],
    });

    const result = await projection.read();
    expect(result.status).toBe('ok');
    expect(result.items[0]).toMatchObject({
      partitionKind: 'personal-in-space',
      status: 'unavailable',
      reviewReadiness: 'unavailable',
    });
    expect(service.resolve).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();
  });
});
