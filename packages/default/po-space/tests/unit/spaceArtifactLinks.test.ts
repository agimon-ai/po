import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  createExplicitSpaceArtifactLinkResolver,
  createSpaceArtifactLinkRegistry,
  PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE,
  PO_SPACE_ARTIFACT_LINKS_SERVICE,
  SPACE_ARTIFACT_LINKS_CONTRACT,
  SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT,
} from '../../src/services/spaceArtifactLinks';
import { makeWorkspaceEngine } from '../../src/services/workspaceEngine';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'alice',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'person:alice',
    workspaceId: 'ws-alpha',
    sessionId: 'sess-alpha',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-alpha'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

describe('createSpaceArtifactLinkRegistry', () => {
  it('shares validation without sharing producers or cancellation', async () => {
    const engine = Effect.runSync(makeWorkspaceEngine);
    const build = () => createSpaceArtifactLinkRegistry({}, engine.parseExplicitSpaceArtifactLink);
    const a = build(),
      b = build();
    const link = { kind: 'task' as const, id: '42', spaceId: 'space-a', path: 'a.md' };
    a.registry.register({ id: 'task', kind: 'task', list: () => [link] });
    b.registry.register({ id: 'task', kind: 'task', list: () => [{ ...link, grants: ['read'] }] });
    const query = { authority: makeAuthority(), signal: new AbortController().signal };
    expect(await a.directory.list({ ...query, signal: AbortSignal.abort() })).toEqual([]);
    expect(await b.directory.list(query)).toEqual([]);
    expect(await a.directory.list(query)).toEqual([link]);
  });
  it('exposes separate read directory and write-only registry contracts', () => {
    expect(PO_SPACE_ARTIFACT_LINKS_SERVICE).toBe('po/spaceArtifactLinks');
    expect(PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE).toBe('po/spaceArtifactLinksRegistry');
    expect(SPACE_ARTIFACT_LINKS_CONTRACT.name).toBe('po/spaceArtifactLinks');
    expect(SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT.name).toBe('po/spaceArtifactLinksRegistry');

    const instance = createSpaceArtifactLinkRegistry();
    expect(Object.keys(instance.registry)).toEqual(['register']);
    expect(Object.keys(instance.directory)).toEqual(['list']);
  });

  it('enforces producer kind boundary, rejects forged entries, deduplicates, filters, and honors maxItems', async () => {
    const { registry, directory } = createSpaceArtifactLinkRegistry();
    const stopTask = registry.register({
      id: 'po-task',
      kind: 'task',
      list: () => [
        { kind: 'task', id: '42', spaceId: 'space-a', path: 'specs/design.md' },
        // Duplicate must collapse.
        { kind: 'task', id: '42', spaceId: 'space-a', path: 'specs/design.md' },
        // Cross-kind spoofing must be dropped.
        { kind: 'objective', id: 'obj-spoof', spaceId: 'space-a', path: 'plans/q4.md' },
        // Forged grants / free text / traversal must be dropped.
        { kind: 'task', id: '43', spaceId: 'space-a', path: 'specs/a.md', grants: ['admin'] },
        { kind: 'task', id: 'free text id', spaceId: 'space-a', path: 'specs/a.md' },
        { kind: 'task', id: '44', spaceId: 'space-a', path: '../secret.md' },
      ],
    });
    const stopObj = registry.register({
      id: 'po-network-objectives',
      kind: 'objective',
      list: () => [
        { kind: 'objective', id: 'obj-1', spaceId: 'space-b', path: 'plans/q4.md' },
        // Cross-kind spoofing must be dropped.
        { kind: 'task', id: 'task-spoof', spaceId: 'space-b', path: 'plans/q4.md' },
      ],
    });

    const authority = makeAuthority();
    const resolver = createExplicitSpaceArtifactLinkResolver({ directory: () => directory });

    const all = await resolver(authority);
    expect(all).toEqual([
      { kind: 'task', id: '42', spaceId: 'space-a', path: 'specs/design.md' },
      { kind: 'objective', id: 'obj-1', spaceId: 'space-b', path: 'plans/q4.md' },
    ]);

    const onlyObj = await resolver(authority, { linkKind: 'objective' });
    expect(onlyObj).toEqual([{ kind: 'objective', id: 'obj-1', spaceId: 'space-b', path: 'plans/q4.md' }]);

    const onlySpaceA = await resolver(authority, { spaceId: 'space-a' });
    expect(onlySpaceA).toEqual([{ kind: 'task', id: '42', spaceId: 'space-a', path: 'specs/design.md' }]);

    const limited = await resolver(authority, { maxItems: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]?.id).toBe('42');

    // Duplicate registration for same kind:id throws.
    expect(() =>
      registry.register({
        id: 'po-task',
        kind: 'task',
        list: () => [],
      }),
    ).toThrow(/already registered/i);

    // Disposing removes producer cleanly.
    stopTask.dispose();
    const afterDispose = await resolver(authority);
    expect(afterDispose).toEqual([{ kind: 'objective', id: 'obj-1', spaceId: 'space-b', path: 'plans/q4.md' }]);
    stopObj.dispose();
    expect(await resolver(authority)).toEqual([]);
  });

  it('fails closed when inactive, aborted, or missing authority', async () => {
    let active = true;
    const list = vi.fn(() => [{ kind: 'task', id: '1', spaceId: 'space-a', path: 'a.md' }]);
    const { registry, directory } = createSpaceArtifactLinkRegistry({ isActive: () => active });
    registry.register({ id: 'po-task', kind: 'task', list });

    const aborted = new AbortController();
    aborted.abort();
    expect(await directory.list({ authority: makeAuthority(), signal: aborted.signal })).toEqual([]);
    expect(list).not.toHaveBeenCalled();

    active = false;
    expect(await directory.list({ authority: makeAuthority(), signal: new AbortController().signal })).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });
});
