import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  type InlineProfileInput,
  loadProfileManagementCatalogAsync,
  loadProfilesAsync,
} from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createProfileSources,
  PROFILE_SOURCES_CONTRACT,
  readProfileSources,
} from '../../../src/services/profileSources';
import {
  bindProfileSourcesRefresh,
  candidateOwnerIdentity,
  createSessionProfileIdentityResolver,
  resolveOwnerProfileIdentity,
} from '../../../src/services/sessionProfileIdentity';
import { profileBindingKey, profileCatalogDigest } from '../../../src/services/sessionProfileIdentity/ownerKeys';

const testPath = createNodePlatform().path;

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const temporaries: string[] = [];

afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function write(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-profile-id-')));
  temporaries.push(root);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, repo, home, env: createNodePlatform().env(root) };
}

function pluginCandidate(
  name: string,
  opts: {
    displayName?: string;
    icon?: string;
    rawProfileMd?: string;
    org?: string;
    mailbox?: string;
    ref?: string;
  } = {},
): InlineProfileInput {
  const profileMd = opts.rawProfileMd ?? `---\nname: ${opts.displayName ?? name}\n---\nYou are ${name}.`;
  return {
    name,
    source: `unsendbox:${name}`,
    files: { 'profile.md': profileMd },
    ...(opts.icon === undefined ? {} : { icon: opts.icon }),
    ...(opts.org !== undefined && opts.mailbox !== undefined && opts.ref !== undefined
      ? {
          integration: {
            provider: 'unsendbox',
            organizationId: opts.org,
            mailboxId: opts.mailbox,
            credentialRef: opts.ref,
            secrets: {},
          },
        }
      : {}),
  };
}

describe('sessionProfileIdentity', () => {
  it('distinguishes colon-tuple bindings, unintegrated vs integrated, two PO_HOME catalogs, and managed===undefined', async () => {
    const { root, repo, home, env } = fixture();
    const homeA = path.join(root, 'po-home-a');
    const homeB = path.join(root, 'po-home-b');
    write(path.join(homeA, 'agents/ada/profile.md'), '---\nname: Ada A\n---\nPersona A.');
    write(path.join(homeA, 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');
    write(path.join(homeB, 'agents/ada/profile.md'), '---\nname: Ada B\n---\nPersona B.');
    write(path.join(homeB, 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');

    const filesA = await loadProfilesAsync(env, repo, context, home, { PO_HOME: homeA }, testPath);
    const managedA = await loadProfileManagementCatalogAsync(env, repo, context, home, { PO_HOME: homeA }, testPath);
    const filesB = await loadProfilesAsync(env, repo, context, home, { PO_HOME: homeB }, testPath);
    const managedB = await loadProfileManagementCatalogAsync(env, repo, context, home, { PO_HOME: homeB }, testPath);

    const candA = await candidateOwnerIdentity(testPath, filesA, managedA, undefined, undefined, repo, 'ada');
    const candB = await candidateOwnerIdentity(testPath, filesB, managedB, undefined, undefined, repo, 'ada');
    expect(candA?.owner?.origin).toBe('personal');
    expect(candB?.owner?.origin).toBe('personal');
    expect(candA?.owner?.catalogDigest).toBe(await profileCatalogDigest(path.resolve(homeA, 'profiles.yaml')));
    expect(candB?.owner?.catalogDigest).toBe(await profileCatalogDigest(path.resolve(homeB, 'profiles.yaml')));
    expect(profileOwnerKey(candA!.owner!)).not.toBe(profileOwnerKey(candB!.owner!));

    // managed === undefined keeps file winner with owner: undefined and never falls through to plugin.
    const sources = createProfileSources();
    sources.register('unsendbox', { list: () => [pluginCandidate('ada', { org: 'o:1', mailbox: 'm:2', ref: 'r:3' })] });
    const withoutManaged = await candidateOwnerIdentity(testPath, filesA, undefined, sources, undefined, repo, 'ada');
    expect(withoutManaged?.profile.name).toBe('ada');
    expect(withoutManaged?.owner).toBeUndefined();

    // Colon-containing tuple fields stay unambiguous and distinct from unintegrated.
    const k1 = profileBindingKey({ provider: 'unsendbox', organizationId: 'a:b', mailboxId: 'c', credentialRef: 'r' });
    const k2 = profileBindingKey({ provider: 'unsendbox', organizationId: 'a', mailboxId: 'b:c', credentialRef: 'r' });
    expect(k1).not.toBe(k2);
    expect(profileBindingKey(undefined)).toBeNull();
  });

  it('handles plugin owner verification: legacy unproven, source throw, invalid/ambiguous/hasLoadFailure, malformed YAML, genuine removal, and shadowed mailbox', async () => {
    const { repo, home, env } = fixture();
    const binding = { provider: 'unsendbox', organizationId: 'org-1', mailboxId: 'mb-1', credentialRef: 'ref-1' };
    const bindingKey = profileBindingKey(binding)!;
    const owner = {
      name: 'agent-1',
      origin: 'plugin' as const,
      sourceId: 'unsendbox',
      bindingKey,
    };

    // Legacy unproven (missing bindingKey) -> indeterminate.
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: undefined,
        scope: undefined,
        activeProfile: 'agent-1',
        owner: { name: 'agent-1', origin: 'plugin', sourceId: 'unsendbox' },
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Source list throws -> indeterminate.
    const throwingSources = createProfileSources();
    throwingSources.register('unsendbox', {
      list: () => {
        throw new Error('boom');
      },
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: throwingSources,
        scope: undefined,
        activeProfile: 'agent-1',
        owner,
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Malformed YAML in profile.md -> indeterminate.
    const malformedSources = createProfileSources();
    malformedSources.register('unsendbox', {
      list: () => [
        pluginCandidate('agent-1', {
          rawProfileMd: '---\nname: [unclosed\n---\nBody.',
          org: 'org-1',
          mailbox: 'mb-1',
          ref: 'ref-1',
        }),
      ],
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: malformedSources,
        scope: undefined,
        activeProfile: 'agent-1',
        owner,
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Ambiguous (>1 matching owners) -> indeterminate.
    const ambiguousSources = createProfileSources();
    ambiguousSources.register('unsendbox', {
      list: () => [
        pluginCandidate('agent-1', { org: 'org-1', mailbox: 'mb-1', ref: 'ref-1' }),
        pluginCandidate('agent-1', { org: 'org-1', mailbox: 'mb-1', ref: 'ref-1' }),
      ],
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: ambiguousSources,
        scope: undefined,
        activeProfile: 'agent-1',
        owner,
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Missing with owner-ref load failure -> indeterminate; unrelated ref failure -> withdrawn.
    const failedRefSources = createProfileSources();
    let failedRef: string | undefined = 'ref-1';
    failedRefSources.register('unsendbox', {
      list: () => [],
      hasLoadFailure: (_scope, ref) => ref === failedRef,
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: failedRefSources,
        scope: undefined,
        activeProfile: 'agent-1',
        owner,
      }),
    ).toEqual({ kind: 'indeterminate' });

    failedRef = 'ref-other';
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: failedRefSources,
        scope: undefined,
        activeProfile: 'agent-1',
        owner,
      }),
    ).toEqual({ kind: 'withdrawn' });

    // Shadowed by a different mailbox -> withdrawn (never adopts new mailbox's icon).
    const shadowedSources = createProfileSources();
    shadowedSources.register('unsendbox', {
      list: () => [pluginCandidate('agent-1', { org: 'org-1', mailbox: 'mb-2', ref: 'ref-2', icon: PNG_DATA_URL })],
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: shadowedSources,
        scope: undefined,
        activeProfile: 'agent-1',
        owner,
      }),
    ).toEqual({ kind: 'withdrawn' });
  });

  it('handles file owner verification: repo vs personal, transient reread recovery, and genuine removal', async () => {
    const { repo, home, env } = fixture();
    write(path.join(repo, 'agents/rhea/profile.md'), '---\nname: Rhea\nicon: avatar.png\n---\nPersona.');
    write(path.join(repo, 'agents/rhea/avatar.png'), PNG_BYTES);
    write(path.join(repo, '.po/profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');

    const repoOwner = {
      name: 'rhea',
      origin: 'repository' as const,
      sourceId: 'files',
      sourceRoot: path.resolve(repo),
      bindingKey: null,
    };

    // One-shot transient icon read failure -> indeterminate, then recovers on retry.
    const originalReadBinary = env.readBinaryFile.bind(env);
    let failCount = 0;
    const readBinarySpy = vi.spyOn(env, 'readBinaryFile').mockImplementation(async (target, ioCtx) => {
      if (failCount < 2 && target.endsWith('avatar.png')) {
        failCount += 1;
        throw new Error('transient EIO');
      }
      return originalReadBinary(target, ioCtx);
    });
    try {
      expect(
        await resolveOwnerProfileIdentity({
          path: testPath,
          fs: env,
          context,
          configRoot: repo,
          configHomeDirectory: home,
          sources: undefined,
          scope: undefined,
          activeProfile: 'rhea',
          owner: repoOwner,
        }),
      ).toEqual({ kind: 'indeterminate' });

      expect(
        await resolveOwnerProfileIdentity({
          path: testPath,
          fs: env,
          context,
          configRoot: repo,
          configHomeDirectory: home,
          sources: undefined,
          scope: undefined,
          activeProfile: 'rhea',
          owner: repoOwner,
        }),
      ).toEqual({
        kind: 'resolved',
        owner: repoOwner,
        identity: { name: 'Rhea', icon: PNG_DATA_URL, ownerKey: profileOwnerKey(repoOwner) },
      });
    } finally {
      readBinarySpy.mockRestore();
    }

    // Personal owner with same name is distinct from repository owner (takeover rejected -> withdrawn).
    const personalOwner = {
      name: 'rhea',
      origin: 'personal' as const,
      sourceId: 'files',
      catalogDigest: await profileCatalogDigest(path.resolve(home, '.po/profiles.yaml')),
      bindingKey: null,
    };
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: undefined,
        scope: undefined,
        activeProfile: 'rhea',
        owner: personalOwner,
      }),
    ).toEqual({ kind: 'withdrawn' });

    // Genuine removal from disk -> withdrawn.
    fs.rmSync(path.join(repo, 'agents/rhea'), { recursive: true, force: true });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: undefined,
        scope: undefined,
        activeProfile: 'rhea',
        owner: repoOwner,
      }),
    ).toEqual({ kind: 'withdrawn' });
  });

  it('replaces a stalled workspace warmup without letting stale cleanup remove its successor', async () => {
    const { repo, home, env } = fixture();
    const host = await PoServerScope.open('host');
    const stalled = () => {
      const registry = createProfileSources();
      let finish!: () => void;
      const wait = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const ready = vi.fn((_scope: unknown, _signal: AbortSignal) => wait);
      registry.register('remote', { list: () => [], isScopeReady: () => false, ready });
      return { registry, ready, finish };
    };
    const old = stalled();
    const next = stalled();
    const onSourceReady = vi.fn();
    const resolve = createSessionProfileIdentityResolver({
      path: testPath,
      fs: env,
      context,
      onSourceReady,
      sourcesForScope: (scope) => readProfileSources(host, scope),
    });
    const refresh = () =>
      resolve({
        session: { workspaceId: 'w', configRoot: repo, configHomeDirectory: home },
        root: repo,
        profile: 'remote',
        mode: 'selection',
      });
    try {
      const withdraw = await host.bind(PROFILE_SOURCES_CONTRACT, old.registry);
      await refresh();
      await refresh();
      expect(old.ready).toHaveBeenCalledOnce();
      await withdraw();
      await host.bind(PROFILE_SOURCES_CONTRACT, next.registry);
      await refresh();
      expect(next.ready).toHaveBeenCalledOnce();
      expect(old.ready.mock.calls[0]![1].aborted).toBe(true);
      old.finish();
      await refresh();
      expect(next.ready).toHaveBeenCalledOnce();
      expect(onSourceReady).not.toHaveBeenCalled();
      next.finish();
      await vi.waitFor(() => expect(onSourceReady).toHaveBeenCalledOnce());
    } finally {
      await host.dispose();
    }
  });

  it('deduplicates and coalesces ProfileSources refreshes across server scopes and warms unready scopes once', async () => {
    const { repo, home, env } = fixture();
    const sources = createProfileSources();
    let listener: (() => void) | undefined;
    let ready = false;
    const readySpy = vi.fn(async () => {
      ready = true;
    });
    sources.register('unsendbox', {
      list: () => (ready ? [pluginCandidate('agent-1', { displayName: 'Agent 1', icon: PNG_DATA_URL })] : []),
      isScopeReady: () => ready,
      ready: readySpy,
      onChange: (cb) => {
        listener = cb;
        return () => {
          if (listener === cb) listener = undefined;
        };
      },
    });

    // Two scopes bind the same registry: one change subscription serves both.
    const hostRoot = await PoServerScope.open('host');
    const wsRoot = await PoServerScope.open('host');
    const hostFiber = { dispose: await hostRoot.bind(PROFILE_SOURCES_CONTRACT, sources) };
    const wsFiber = { dispose: await wsRoot.bind(PROFILE_SOURCES_CONTRACT, sources) };

    const onRefresh = vi.fn();
    const binding = bindProfileSourcesRefresh([hostRoot, wsRoot], onRefresh);
    await Promise.resolve();
    onRefresh.mockClear();

    // Burst of synchronous change emissions coalesces into a single microtask refresh.
    listener?.();
    listener?.();
    listener?.();
    await Promise.resolve();
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Resolver deduplicates background ready() and invokes onSourceReady.
    const onSourceReady = vi.fn();
    const resolver = createSessionProfileIdentityResolver({
      path: testPath,
      fs: env,
      context,
      sourcesForScope: () => sources,
      onSourceReady,
    });
    const makeSession = () => ({
      id: 's1',
      name: 'S1',
      cwd: repo,
      configRoot: repo,
      configHomeDirectory: home,
      createdAt: 'now',
      updatedAt: 'now',
      phase: 'idle' as const,
      everPrompted: false,
      awaitingInput: false,
      host: {} as never,
    });
    const outcome = await resolver({
      session: makeSession(),
      root: repo,
      profile: 'agent-1',
      mode: 'selection',
    });
    expect(outcome).toEqual({ kind: 'indeterminate' });
    await vi.waitFor(() => expect(onSourceReady).toHaveBeenCalledTimes(1));
    expect(readySpy).toHaveBeenCalledTimes(1);

    // After source is ready, provisional selection resolves, proven owner resolves, and missing profile is withdrawn.
    const passCache = new Map<string, unknown>();
    const resolved = await resolver({
      session: makeSession(),
      root: repo,
      profile: 'agent-1',
      mode: 'selection',
      passCache,
    });
    expect(resolved).toMatchObject({
      kind: 'resolved',
      identity: { displayName: 'Agent 1', icon: PNG_DATA_URL },
    });

    const provenOwner = {
      name: 'agent-1',
      origin: 'plugin' as const,
      sourceId: 'unsendbox',
      bindingKey: null,
    };
    expect(
      await resolver({
        session: makeSession(),
        root: repo,
        profile: 'agent-1',
        appliedProfile: provenOwner,
        mode: 'refresh',
        passCache,
      }),
    ).toEqual({
      kind: 'resolved',
      identity: { displayName: 'Agent 1', icon: PNG_DATA_URL, ownerKey: profileOwnerKey(provenOwner) },
    });

    // Legacy unproven appliedProfile -> indeterminate.
    expect(
      await resolver({
        session: makeSession(),
        root: repo,
        profile: 'agent-1',
        appliedProfile: { name: 'agent-1', origin: 'plugin', sourceId: 'unsendbox' },
        mode: 'refresh',
        passCache,
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Missing profile when ready -> withdrawn.
    expect(
      await resolver({
        session: makeSession(),
        root: repo,
        profile: 'ghost',
        mode: 'selection',
        passCache,
      }),
    ).toEqual({ kind: 'withdrawn' });

    binding.dispose();
    binding.dispose();
    await wsFiber.dispose();
    await hostFiber.dispose();
    await wsRoot.dispose();
    await hostRoot.dispose();
  });

  it('covers file front-matter absent/malformed/missing-icon, catalog errors, and plugin unready/invalid/withdrawn paths', async () => {
    const { repo, home, env } = fixture();
    write(path.join(repo, 'agents/plain/profile.md'), 'Plain body without front-matter.');
    write(path.join(repo, 'agents/noicon/profile.md'), '---\nname: NoIcon\nicon: missing.png\n---\nBody.');
    write(path.join(repo, 'agents/badfm/profile.md'), '---\nname: [broken\n---\nBody.');
    write(path.join(repo, '.po/profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');

    const repoOwner = (name: string) => ({
      name,
      origin: 'repository' as const,
      sourceId: 'files',
      sourceRoot: path.resolve(repo),
      bindingKey: null,
    });

    const plainRes = await resolveOwnerProfileIdentity({
      path: testPath,
      fs: env,
      context,
      configRoot: repo,
      configHomeDirectory: home,
      sources: undefined,
      scope: undefined,
      activeProfile: 'plain',
      owner: repoOwner('plain'),
    });
    expect(plainRes).toEqual({
      kind: 'resolved',
      owner: repoOwner('plain'),
      identity: { ownerKey: profileOwnerKey(repoOwner('plain')) },
    });

    const noIconRes = await resolveOwnerProfileIdentity({
      path: testPath,
      fs: env,
      context,
      configRoot: repo,
      configHomeDirectory: home,
      sources: undefined,
      scope: undefined,
      activeProfile: 'noicon',
      owner: repoOwner('noicon'),
    });
    expect(noIconRes).toEqual({
      kind: 'resolved',
      owner: repoOwner('noicon'),
      identity: { name: 'NoIcon', ownerKey: profileOwnerKey(repoOwner('noicon')) },
    });

    const badFmRes = await resolveOwnerProfileIdentity({
      path: testPath,
      fs: env,
      context,
      configRoot: repo,
      configHomeDirectory: home,
      sources: undefined,
      scope: undefined,
      activeProfile: 'badfm',
      owner: repoOwner('badfm'),
    });
    expect(badFmRes).toEqual({ kind: 'indeterminate' });

    // Malformed profiles.yaml -> indeterminate.
    write(path.join(repo, '.po/profiles.yaml'), 'profiles: [broken');
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: undefined,
        scope: undefined,
        activeProfile: 'plain',
        owner: repoOwner('plain'),
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Plugin unready / throwing isScopeReady / invalid candidate -> indeterminate.
    const unreadySources = createProfileSources();
    unreadySources.register('unsendbox', {
      list: () => [],
      isScopeReady: () => false,
    });
    const pluginOwner = { name: 'p1', origin: 'plugin' as const, sourceId: 'unsendbox', bindingKey: null };
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: unreadySources,
        scope: { workspaceId: 'w1' },
        activeProfile: 'p1',
        owner: pluginOwner,
      }),
    ).toEqual({ kind: 'indeterminate' });

    const invalidSources = createProfileSources();
    invalidSources.register('unsendbox', {
      list: () => [{ name: 'p1', source: 'unsendbox:p1', files: {} }],
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: invalidSources,
        scope: undefined,
        activeProfile: 'p1',
        owner: pluginOwner,
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Malformed bindingKey JSON + throwing isScopeReady + throwing hasLoadFailure.
    const throwingHooksSources = createProfileSources();
    throwingHooksSources.register('unsendbox', {
      list: () => [],
      isScopeReady: () => {
        throw new Error('ready boom');
      },
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: throwingHooksSources,
        scope: undefined,
        activeProfile: 'p1',
        owner: { name: 'p1', origin: 'plugin', sourceId: 'unsendbox', bindingKey: '{bad-json' },
      }),
    ).toEqual({ kind: 'indeterminate' });

    const throwingFailureSources = createProfileSources();
    throwingFailureSources.register('unsendbox', {
      list: () => [],
      hasLoadFailure: () => {
        throw new Error('failure boom');
      },
    });
    expect(
      await resolveOwnerProfileIdentity({
        path: testPath,
        fs: env,
        context,
        configRoot: repo,
        configHomeDirectory: home,
        sources: throwingFailureSources,
        scope: undefined,
        activeProfile: 'p1',
        owner: { name: 'p1', origin: 'plugin', sourceId: 'unsendbox', bindingKey: '{bad-json' },
      }),
    ).toEqual({ kind: 'indeterminate' });

    // bindProfileSourcesRefresh addRoot after dispose and throwing stop cleanup.
    const r1 = await PoServerScope.open('host');
    const stopThrowsSources = createProfileSources();
    stopThrowsSources.register('u', {
      list: () => [],
      onChange: () => () => {
        throw new Error('stop boom');
      },
    });
    const f1 = { dispose: await r1.bind(PROFILE_SOURCES_CONTRACT, stopThrowsSources) };
    const refBinding = bindProfileSourcesRefresh([], () => undefined);
    const removeR1 = refBinding.addRoot(r1);
    removeR1();
    removeR1();
    refBinding.dispose();
    const afterDispose = refBinding.addRoot(r1);
    afterDispose();
    await f1.dispose();
    await r1.dispose();

    // Resolver branches: appliedProfile withdrawn/indeterminate, ready() rejection, and malformed catalog.
    const failingReadySources = createProfileSources();
    failingReadySources.register('unsendbox', {
      list: () => [],
      isScopeReady: () => false,
      ready: async () => {
        throw new Error('ready failed');
      },
      hasLoadFailure: () => {
        throw new Error('fail probe');
      },
    });
    const resolver = createSessionProfileIdentityResolver({
      path: testPath,
      fs: env,
      context,
      sourcesForScope: () => failingReadySources,
    });
    const session = {
      id: 's-branch',
      workspaceId: 'w1',
      name: 'Branch',
      cwd: repo,
      configRoot: repo,
      configHomeDirectory: home,
      createdAt: 'now',
      updatedAt: 'now',
      phase: 'idle' as const,
      everPrompted: false,
      awaitingInput: false,
      host: {} as never,
    };
    expect(
      await resolver({
        session,
        root: repo,
        profile: 'p1',
        appliedProfile: pluginOwner,
        mode: 'refresh',
      }),
    ).toEqual({ kind: 'indeterminate' });
    // Malformed profiles.yaml on provisional selection -> indeterminate.
    expect(
      await resolver({
        session,
        root: repo,
        profile: 'p1',
        mode: 'selection',
      }),
    ).toEqual({ kind: 'indeterminate' });

    // Valid profiles.yaml with throwing hasLoadFailure -> indeterminate.
    write(path.join(repo, '.po/profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');
    const failProbeResolver = createSessionProfileIdentityResolver({
      path: testPath,
      fs: env,
      context,
      sourcesForScope: () => throwingFailureSources,
    });
    expect(await failProbeResolver({ session, root: repo, profile: 'ghost', mode: 'selection' })).toEqual({
      kind: 'indeterminate',
    });
    const throwReadyResolver = createSessionProfileIdentityResolver({
      path: testPath,
      fs: env,
      context,
      sourcesForScope: () => throwingHooksSources,
    });
    expect(await throwReadyResolver({ session, root: repo, profile: 'ghost', mode: 'selection' })).toEqual({
      kind: 'indeterminate',
    });
    const emptySources = createProfileSources();
    emptySources.register('unsendbox', { list: () => [] });
    const withdrawnResolver = createSessionProfileIdentityResolver({
      path: testPath,
      fs: env,
      context,
      sourcesForScope: () => emptySources,
    });
    expect(
      await withdrawnResolver({
        session: { ...session, configRoot: undefined },
        root: repo,
        profile: 'p1',
        appliedProfile: pluginOwner,
        mode: 'refresh',
      }),
    ).toEqual({ kind: 'withdrawn' });
    await Promise.resolve();
  });
});
