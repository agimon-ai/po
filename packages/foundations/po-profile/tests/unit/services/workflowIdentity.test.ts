import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import {
  PO_WORKFLOW_IDENTITY_CONTRACT,
  type PoWorkflowIdentityRequirements,
  type PoWorkflowIdentityService,
} from '@agimon-ai/po-core/workflow';
import { describe, expect, it, vi } from 'vitest';

import { ProfileProviderCheckError } from '../../../src/dataTypes/workflowIdentityErrors';
import {
  bindPoWorkflowIdentity,
  computeProfileContentDigest,
  computeProfilePolicyDigest,
  createPoWorkflowIdentity,
  createProfileProviderChecks,
} from '../../../src/services/workflowIdentity';
import { TestScope } from '../../support/routeHarness';

function makeRequirements(overrides?: Partial<PoWorkflowIdentityRequirements>): PoWorkflowIdentityRequirements {
  return {
    definition: { source: 'repo', key: 'editorial/publish' },
    revision: 'rev-1',
    roles: ['writer', 'editor'],
    groups: [
      { kind: 'job', job: 'draft', roles: ['writer'] },
      { kind: 'job', job: 'review', roles: ['editor'] },
    ],
    ...overrides,
  };
}

function makeProfile(overrides: Partial<AgentProfile> & { name: string }): AgentProfile {
  return {
    persona: `agents/${overrides.name}`,
    personaRoot: '/workspace',
    env: {},
    personaPrompt: `# ${overrides.name}`,
    ...overrides,
  };
}

describe('po-profile workflowIdentity service', () => {
  it('discovers canonical Po profiles by id and matching roles, skipping profiles without id', async () => {
    const controller = new AbortController();
    const profiles: AgentProfile[] = [
      makeProfile({
        id: '01JWX000000000000000000001',
        name: 'alice',
        roles: ['writer', 'researcher'],
        identity: { name: 'Alice Writer' },
        content: { videoVoice: 'en-US-ava' },
      }),
      makeProfile({
        id: '01JWX000000000000000000002',
        name: 'bob',
        roles: ['editor'],
      }),
      makeProfile({
        id: '01JWX000000000000000000003',
        name: 'ops',
        roles: ['deployer'],
      }),
      makeProfile({
        name: 'unidentified-writer',
        roles: ['writer'],
      }),
    ];

    const service = createPoWorkflowIdentity({
      workspaceId: () => 'ws-main',
      signal: controller.signal,
      loadProfiles: async () => profiles,
    });

    const discovery = await service.discover!(makeRequirements());
    expect(discovery.scope.workspaceId).toBe('ws-main');
    expect(discovery.scope.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(discovery.candidates).toEqual([
      {
        ref: '01JWX000000000000000000001',
        label: 'Alice Writer',
        roles: ['researcher', 'writer'],
        voiceConfigured: true,
      },
      {
        ref: '01JWX000000000000000000002',
        label: 'bob',
        roles: ['editor'],
        voiceConfigured: false,
      },
    ]);
  });

  it('allocates profiles by id, computes contentDigest and policyDigest without secrets, and revalidates cleanly', async () => {
    const controller = new AbortController();
    let alice = makeProfile({
      id: '01JWX000000000000000000001',
      name: 'alice',
      roles: ['writer'],
      preset: 'editorial',
      domains: ['publishing', 'seo'],
      content: { gender: 'female', channels: ['blog'] },
      personaPrompt: 'Alice persona v1',
      secrets: {
        CMS_API_KEY: {
          vault: { namespace: 'secrets', key: 'CMS_KEY' },
          purposes: ['env'],
          allowedOrigins: [],
        },
      },
      integration: {
        provider: 'unsendbox',
        organizationId: 'org-1',
        mailboxId: 'mb-1',
        credentialRef: 'cred-1',
        secrets: {
          MAIL_PASS: {
            credentialId: 'c-1',
            field: 'password',
            purposes: ['env'],
            allowedOrigins: [],
          },
        },
      },
    });
    const bob = makeProfile({
      id: '01JWX000000000000000000002',
      name: 'bob',
      roles: ['editor'],
      personaPrompt: 'Bob persona v1',
    });

    let workspace = 'ws-main';
    const service = createPoWorkflowIdentity({
      workspaceId: () => workspace,
      signal: controller.signal,
      loadProfiles: async () => [alice, bob],
    });

    const requirements = makeRequirements();
    const allocation = await service.allocate!({
      requirements,
      assignments: {
        writer: '01JWX000000000000000000001',
        editor: '01JWX000000000000000000002',
      },
    });

    expect(allocation.profiles).toHaveLength(2);
    const aliceAllocated = allocation.profiles.find((p) => p.ref === '01JWX000000000000000000001')!;
    const bobAllocated = allocation.profiles.find((p) => p.ref === '01JWX000000000000000000002')!;
    expect(aliceAllocated.profile).toBe('alice');
    expect(aliceAllocated.provider).toEqual({
      provider: 'unsendbox',
      organizationId: 'org-1',
      mailboxId: 'mb-1',
      credentialRef: 'cred-1',
    });
    expect(bobAllocated.provider).toEqual({
      provider: 'po',
      organizationId: 'ws-main',
      mailboxId: '01JWX000000000000000000002',
      credentialRef: 'po:profile:01JWX000000000000000000002',
    });
    expect(aliceAllocated.contentDigest).toBe(await computeProfileContentDigest(alice, 'Alice persona v1'));
    expect(aliceAllocated.policyDigest).toBe(await computeProfilePolicyDigest(alice));

    // Unchanged allocation revalidates cleanly.
    await expect(service.revalidateAllocation!(allocation)).resolves.toEqual(allocation);

    // Persona text drift -> contentDigest.
    const savedAlice = alice;
    alice = { ...savedAlice, personaPrompt: 'Alice persona v2' };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/contentDigest/);

    // Content metadata drift -> contentDigest.
    alice = { ...savedAlice, content: { gender: 'female', channels: ['blog', 'youtube'] } };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/contentDigest/);

    // Roles drift -> contentDigest.
    alice = { ...savedAlice, roles: ['writer', 'strategist'] };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/contentDigest/);

    // Preset drift -> policyDigest.
    alice = { ...savedAlice, preset: 'engineering' };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/policyDigest/);

    // Domains drift -> policyDigest.
    alice = { ...savedAlice, domains: ['publishing'] };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/policyDigest/);

    // Secret ref NAME drift -> policyDigest.
    alice = {
      ...savedAlice,
      secrets: {
        CMS_API_TOKEN: {
          vault: { namespace: 'secrets', key: 'CMS_KEY' },
          purposes: ['env'],
          allowedOrigins: [],
        },
      },
    };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/policyDigest/);

    // Profile rename drift -> profile.
    alice = { ...savedAlice, name: 'alice-renamed' };
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/profile/);

    // Workspace drift -> workspace.
    alice = savedAlice;
    workspace = 'ws-other';
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/workspace/);
  });

  it('invokes PROFILE_PROVIDER_CHECK_CONTRACT only for registered providers, folds digest into policyDigest, and fails closed on non-ready', async () => {
    const controller = new AbortController();
    const checks = createProfileProviderChecks();

    let unsendboxDigest = 'provider-rev-1';
    let unsendboxFailure: { code: string; reason: string; transient: boolean } | undefined;
    const unsendboxSpy = vi.fn(async (binding) => {
      // Confirm no secret values are passed, only non-secret binding fields + secretNames.
      expect(binding).toEqual({
        provider: 'unsendbox',
        organizationId: 'org-1',
        mailboxId: 'mb-1',
        credentialRef: 'cred-1',
        secretNames: ['API_KEY'],
      });
      if (unsendboxFailure !== undefined) {
        return { ready: false as const, ...unsendboxFailure };
      }
      return { ready: true as const, digest: unsendboxDigest, extraSecretField: 'must-be-stripped' } as {
        ready: true;
        digest: string;
      };
    });

    const unregister = checks.register('unsendbox', { check: unsendboxSpy });
    expect(() => checks.register('unsendbox', { check: unsendboxSpy })).toThrow(/already registered/);

    const alice = makeProfile({
      id: '01JWX000000000000000000001',
      name: 'alice',
      roles: ['writer'],
      integration: {
        provider: 'unsendbox',
        organizationId: 'org-1',
        mailboxId: 'mb-1',
        credentialRef: 'cred-1',
        secrets: {
          API_KEY: {
            credentialId: 'c-1',
            field: 'token',
            purposes: ['env'],
            allowedOrigins: [],
          },
        },
      },
    });
    const bob = makeProfile({
      id: '01JWX000000000000000000002',
      name: 'bob',
      roles: ['editor'],
      integration: {
        provider: 'unregistered-provider',
        organizationId: 'org-2',
        mailboxId: 'mb-2',
        credentialRef: 'cred-2',
        secrets: {},
      },
    });

    const service = createPoWorkflowIdentity({
      workspaceId: () => 'ws-main',
      providerChecks: () => checks,
      signal: controller.signal,
      loadProfiles: async () => [alice, bob],
    });

    const allocation = await service.allocate!({
      requirements: makeRequirements(),
      assignments: {
        writer: '01JWX000000000000000000001',
        editor: '01JWX000000000000000000002',
      },
    });

    // Checker called only once (for alice's registered 'unsendbox' provider, not bob's unregistered provider).
    expect(unsendboxSpy).toHaveBeenCalledTimes(1);
    const aliceAllocated = allocation.profiles.find((p) => p.ref === '01JWX000000000000000000001')!;
    const withoutProviderDigest = await computeProfilePolicyDigest(alice);
    const withProviderDigest = await computeProfilePolicyDigest(alice, 'provider-rev-1');
    expect(aliceAllocated.policyDigest).toBe(withProviderDigest);
    expect(aliceAllocated.policyDigest).not.toBe(withoutProviderDigest);
    expect(JSON.stringify(allocation)).not.toContain('must-be-stripped');

    // Provider digest drift causes revalidateAllocation to fail with policyDigest drift.
    unsendboxDigest = 'provider-rev-2';
    await expect(service.revalidateAllocation!(allocation)).rejects.toThrow(/policyDigest/);

    // Provider failure throws typed ProfileProviderCheckError with code, reason, transient.
    unsendboxFailure = { code: 'CREDENTIAL_REVOKED', reason: 'Mailbox token expired', transient: false };
    const failure = await service.allocate!({
      requirements: makeRequirements(),
      assignments: {
        writer: '01JWX000000000000000000001',
        editor: '01JWX000000000000000000002',
      },
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProfileProviderCheckError);
    expect(failure).toMatchObject({
      provider: 'unsendbox',
      code: 'CREDENTIAL_REVOKED',
      reason: 'Mailbox token expired',
      transient: false,
    });

    // Transient failure preserves transient: true.
    unsendboxFailure = { code: 'UPSTREAM_503', reason: 'Temporary outage', transient: true };
    await expect(service.revalidateAllocation!(allocation)).rejects.toMatchObject({
      name: 'ProfileProviderCheckError',
      code: 'UPSTREAM_503',
      transient: true,
    });

    // After unregistering, provider check is no longer called.
    unregister();
    unsendboxFailure = undefined;
    unsendboxSpy.mockClear();
    const afterUnregister = await service.allocate!({
      requirements: makeRequirements(),
      assignments: {
        writer: '01JWX000000000000000000001',
        editor: '01JWX000000000000000000002',
      },
    });
    expect(unsendboxSpy).not.toHaveBeenCalled();
    expect(afterUnregister.profiles.find((p) => p.ref === '01JWX000000000000000000001')!.policyDigest).toBe(
      withoutProviderDigest,
    );
  });

  it('rejects invalid assignments, missing roles, duplicate ids, and legacy team resolution', async () => {
    const controller = new AbortController();
    const alice = makeProfile({
      id: '01JWX000000000000000000001',
      name: 'alice',
      roles: ['writer'],
    });
    const service = createPoWorkflowIdentity({
      workspaceId: () => 'ws-main',
      signal: controller.signal,
      loadProfiles: async () => [alice],
    });

    // Missing editor assignment fails validation.
    await expect(
      service.allocate!({
        requirements: makeRequirements(),
        assignments: { writer: '01JWX000000000000000000001' },
      }),
    ).rejects.toThrow(/invalid/);

    // Assigning alice to editor when she does not hold editor fails closed.
    await expect(
      service.allocate!({
        requirements: makeRequirements(),
        assignments: {
          writer: '01JWX000000000000000000001',
          editor: '01JWX000000000000000000001',
        },
      }),
    ).rejects.toThrow(/does not hold required role "editor"/);

    // Duplicate profile ids fail closed.
    const dupService = createPoWorkflowIdentity({
      workspaceId: () => 'ws-main',
      signal: controller.signal,
      loadProfiles: async () => [alice, { ...alice, name: 'alice-copy' }],
    });
    await expect(dupService.discover!(makeRequirements())).rejects.toThrow(/Duplicate Po profile id/);

    // Legacy team resolution is unsupported.
    await expect(service.resolve({ team: 'core', roles: ['writer'] })).rejects.toThrow(/legacy team resolution/);
  });

  it('respects reversible profiles.identityProvider switch: default/plugin does not bind or override; po binds', async () => {
    const controller = new AbortController();
    const scope = new TestScope('session');
    const pluginProvider: PoWorkflowIdentityService = {
      async resolve() {
        throw new Error('plugin-resolve');
      },
      async revalidate() {
        throw new Error('plugin-revalidate');
      },
    };
    scope.provide(PO_WORKFLOW_IDENTITY_CONTRACT, pluginProvider);

    const baseOptions = {
      scope: scope.service,
      workspaceId: () => 'ws-main',
      signal: controller.signal,
      loadProfiles: async () => [makeProfile({ id: '01JWX000000000000000000001', name: 'alice', roles: ['writer'] })],
    };

    // Omitted (default 'plugin') must not bind or override the plugin provider.
    const releaseDefault = await bindPoWorkflowIdentity(baseOptions);
    expect(releaseDefault).toBeUndefined();
    expect(scope.service.resolve(PO_WORKFLOW_IDENTITY_CONTRACT)).toBe(pluginProvider);

    // Explicit 'plugin' must not bind or override the plugin provider.
    const releasePlugin = await bindPoWorkflowIdentity({ ...baseOptions, identityProvider: 'plugin' });
    expect(releasePlugin).toBeUndefined();
    expect(scope.service.resolve(PO_WORKFLOW_IDENTITY_CONTRACT)).toBe(pluginProvider);

    // Explicit 'po' binds Po's workflow identity service and releases cleanly.
    const releasePo = await bindPoWorkflowIdentity({ ...baseOptions, identityProvider: 'po' });
    expect(releasePo).toBeTypeOf('function');
    const bound = scope.service.resolve(PO_WORKFLOW_IDENTITY_CONTRACT);
    expect(bound).toBeDefined();
    expect(bound).not.toBe(pluginProvider);

    const discovery = await bound!.discover!(
      makeRequirements({ roles: ['writer'], groups: [{ kind: 'job', job: 'draft', roles: ['writer'] }] }),
    );
    expect(discovery.candidates).toHaveLength(1);
    expect(discovery.candidates[0]?.ref).toBe('01JWX000000000000000000001');

    await releasePo!();
    expect(scope.service.resolve(PO_WORKFLOW_IDENTITY_CONTRACT)).toBeUndefined();
  });
});
