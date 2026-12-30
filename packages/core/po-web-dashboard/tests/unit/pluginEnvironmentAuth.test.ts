// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const wire = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { fetch: wire.fetch },
  fetchWithStepUp: wire.fetch,
}));

import type { McpCatalogWire } from '../../src/types/plugins';
import {
  DEFAULT_ENVIRONMENT_ID,
  accountIdentityOf,
  checkPluginServerEnvironment,
  environmentDisplayLabel,
  evaluateServerEnvironmentAuth,
  readPluginEnvironmentAuthSnapshot,
} from '../../src/web/lib/pluginEnvironmentAuth';
import { discoverMcpServer } from '../../src/web/lib/pluginMarketplaceApi';

const OWNER = { pluginName: 'demo', pluginId: 'a'.repeat(64) };
const OTHER_OWNER = { pluginName: 'demo', pluginId: 'b'.repeat(64) };
const UUID = '12345678-1234-4234-8234-1234567890ab';

const baseServer = {
  name: 'linear',
  state: 'connected',
  oauthEligible: true,
  pluginOwner: OWNER,
};

const catalogOf = (servers: McpCatalogWire['servers'], repositoryId = 'repo-1'): McpCatalogWire => ({
  repositoryId,
  servers,
});

beforeEach(() => {
  wire.fetch.mockReset();
});

describe('environmentDisplayLabel', () => {
  it('returns human labels and hides raw UUIDs', () => {
    expect(environmentDisplayLabel({ id: 'prod', label: 'Production' })).toBe('Production');
    expect(environmentDisplayLabel({ id: DEFAULT_ENVIRONMENT_ID, label: 'Default' })).toBe(
      'All environments (Default)',
    );
    expect(environmentDisplayLabel({ id: UUID, label: UUID })).toBe('Unnamed environment');
    expect(environmentDisplayLabel({ id: 'env-1', label: '   ' })).toBe('Unnamed environment');
  });
});

describe('accountIdentityOf', () => {
  it('separates verified identities from unverified grants', () => {
    expect(accountIdentityOf({ subject: 'alex@acme.example', issuer: 'linear.app' })).toEqual({
      kind: 'verified',
      subject: 'alex@acme.example',
      issuer: 'linear.app',
      label: 'alex@acme.example at linear.app',
    });
    expect(accountIdentityOf({ subject: 'alex@acme.example' })).toEqual({
      kind: 'unverified',
      label: 'Account not verified',
    });
    expect(accountIdentityOf(undefined)).toEqual({
      kind: 'unverified',
      label: 'Account not verified',
    });
  });
});

describe('evaluateServerEnvironmentAuth', () => {
  it('keeps saved auth, connection status, and account identity strictly separate', () => {
    const direct = evaluateServerEnvironmentAuth({
      repositoryId: 'repo-1',
      pluginName: 'demo',
      serverName: 'linear',
      expectedOwner: OWNER,
      environment: { id: 'prod', label: 'Production' },
      catalog: catalogOf([
        {
          ...baseServer,
          state: 'not-connected',
          signIn: {
            environmentId: 'prod',
            grant: {
              environmentId: 'prod',
              verifiedIdentity: { subject: 'alex@acme.example', issuer: 'linear.app' },
            },
          },
        },
      ]),
    });
    expect(direct.savedAuth).toEqual({ state: 'saved-direct', label: 'Saved for Production' });
    expect(direct.connection).toEqual({ state: 'not-checked', missingKeys: [] });
    expect(direct.account).toEqual({
      kind: 'verified',
      subject: 'alex@acme.example',
      issuer: 'linear.app',
      label: 'alex@acme.example at linear.app',
    });
    expect(direct.ownerVerified).toBe(true);
    expect(direct.canCheck).toBe(true);

    const inherited = evaluateServerEnvironmentAuth({
      repositoryId: 'repo-1',
      pluginName: 'demo',
      serverName: 'linear',
      expectedOwner: OWNER,
      environment: { id: 'staging', label: 'Staging' },
      catalog: catalogOf([
        {
          ...baseServer,
          state: 'failed',
          error: 'Timeout',
          signIn: {
            environmentId: 'staging',
            grant: {
              environmentId: DEFAULT_ENVIRONMENT_ID,
            },
          },
        },
      ]),
    });
    expect(inherited.savedAuth).toEqual({
      state: 'saved-inherited',
      inheritedFrom: DEFAULT_ENVIRONMENT_ID,
      label: 'Inherited from Default',
    });
    expect(inherited.connection).toEqual({ state: 'failed', missingKeys: [], error: 'Timeout' });
    expect(inherited.account).toEqual({ kind: 'unverified', label: 'Account not verified' });

    const none = evaluateServerEnvironmentAuth({
      repositoryId: 'repo-1',
      pluginName: 'demo',
      serverName: 'linear',
      expectedOwner: OWNER,
      environment: { id: 'personal', label: 'Personal' },
      catalog: catalogOf([{ ...baseServer, state: 'needs-auth' }]),
    });
    expect(none.savedAuth).toEqual({ state: 'none', label: 'No saved sign-in' });
    expect(none.connection).toEqual({ state: 'needs-sign-in', missingKeys: [] });
    expect(none.account).toEqual({ kind: 'none' });
  });

  it('prioritizes missing keys in connection state and disables oauth eligibility', () => {
    const result = evaluateServerEnvironmentAuth({
      repositoryId: 'repo-1',
      pluginName: 'demo',
      serverName: 'linear',
      expectedOwner: OWNER,
      environment: { id: 'prod', label: 'Production' },
      catalog: catalogOf([{ ...baseServer, missingSecrets: ['LINEAR_API_KEY'] }]),
    });
    expect(result.connection).toEqual({ state: 'needs-key', missingKeys: ['LINEAR_API_KEY'] });
    expect(result.oauthEligible).toBe(false);
    expect(result.savedAuth.state).toBe('none');
  });

  it('enforces repository, owner, uniqueness, and grant environment identity guards', () => {
    const environment = { id: 'prod', label: 'Production' };
    const cases: { catalog: McpCatalogWire | undefined; expectedOwner?: typeof OWNER }[] = [
      { catalog: undefined },
      { catalog: catalogOf([baseServer], 'other-repo') },
      { catalog: catalogOf([{ ...baseServer, pluginOwner: undefined }]) },
      { catalog: catalogOf([{ ...baseServer, pluginOwner: { pluginName: 'Demo', pluginId: OWNER.pluginId } }]) },
      { catalog: catalogOf([{ ...baseServer, pluginOwner: { pluginName: 'demo', pluginId: 'short' } }]) },
      { catalog: catalogOf([baseServer, baseServer]) },
      { catalog: catalogOf([baseServer]), expectedOwner: OTHER_OWNER },
      {
        catalog: catalogOf([
          {
            ...baseServer,
            signIn: { environmentId: 'staging', grant: { environmentId: 'staging' } },
          },
        ]),
      },
      {
        catalog: catalogOf([
          {
            ...baseServer,
            signIn: { environmentId: 'prod', grant: { environmentId: 'staging' } },
          },
        ]),
      },
    ];
    for (const testCase of cases) {
      const evaluated = evaluateServerEnvironmentAuth({
        repositoryId: 'repo-1',
        pluginName: 'demo',
        serverName: 'linear',
        environment,
        catalog: testCase.catalog,
        ...(testCase.expectedOwner === undefined ? {} : { expectedOwner: testCase.expectedOwner }),
      });
      expect(evaluated.savedAuth.state).toBe('unavailable');
      expect(evaluated.connection.state).toBe('not-checked');
      expect(evaluated.account).toEqual({ kind: 'none' });
      expect(evaluated.ownerVerified).toBe(false);
      expect(evaluated.canCheck).toBe(false);
    }
  });
});

describe('readPluginEnvironmentAuthSnapshot', () => {
  it('automatically reads every environment plus Default without invoking discover', async () => {
    const readProfiles = vi.fn().mockResolvedValue([
      { id: 'prod', label: 'Production' },
      { id: UUID, label: UUID },
    ]);
    const readCatalog = vi.fn(async (_repo: string, envId?: string) => ({
      ok: true as const,
      value: catalogOf([
        {
          ...baseServer,
          signIn:
            envId === 'prod'
              ? {
                  environmentId: 'prod',
                  grant: {
                    environmentId: 'prod',
                    verifiedIdentity: { subject: 'alex@acme.example', issuer: 'linear.app' },
                  },
                }
              : envId === UUID
                ? {
                    environmentId: UUID,
                    grant: {
                      environmentId: DEFAULT_ENVIRONMENT_ID,
                      verifiedIdentity: { subject: 'team@acme.example', issuer: 'linear.app' },
                    },
                  }
                : undefined,
        },
      ]),
    }));

    const snapshot = await readPluginEnvironmentAuthSnapshot({
      repositoryId: 'repo-1',
      pluginName: 'demo',
      serverName: 'linear',
      expectedOwner: OWNER,
      readProfiles,
      readCatalog,
    });

    expect(readCatalog).toHaveBeenCalledTimes(3);
    expect(snapshot.environments.map((item) => item.environment.label)).toEqual([
      'Production',
      'Unnamed environment',
      'All environments (Default)',
    ]);
    expect(snapshot.environments.map((item) => item.savedAuth.state)).toEqual([
      'saved-direct',
      'saved-inherited',
      'none',
    ]);
    expect(snapshot.environments.every((item) => !item.environment.label.includes(UUID))).toBe(true);
    expect(wire.fetch).not.toHaveBeenCalled();
  });

  it('reports unavailable profiles without failing or issuing writes', async () => {
    const snapshot = await readPluginEnvironmentAuthSnapshot({
      repositoryId: 'repo-1',
      pluginName: 'demo',
      serverName: 'linear',
      readProfiles: async () => undefined,
      readCatalog: vi.fn(),
    });
    expect(snapshot.profilesUnavailable).toBe(true);
    expect(snapshot.environments).toEqual([]);
  });
});

describe('discoverMcpServer', () => {
  it('posts exact per-server per-environment discover body', async () => {
    wire.fetch.mockResolvedValueOnce(Response.json(catalogOf([baseServer])));
    const result = await discoverMcpServer('repo-1', 'prod', 'linear', OWNER);
    expect(result.ok).toBe(true);
    expect(wire.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = wire.fetch.mock.calls[0]!;
    expect(String(url)).toContain('/repository/discover');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      repositoryId: 'repo-1',
      environmentId: 'prod',
      serverName: 'linear',
      expectedPluginOwner: OWNER,
    });
  });

  it('refuses incomplete or malformed inputs instead of running a workspace-wide check', async () => {
    expect((await discoverMcpServer('', 'prod', 'linear', OWNER)).ok).toBe(false);
    expect((await discoverMcpServer('repo-1', '', 'linear', OWNER)).ok).toBe(false);
    expect((await discoverMcpServer('repo-1', 'prod', ' ', OWNER)).ok).toBe(false);
    expect((await discoverMcpServer('repo-1', 'prod', 'linear', { pluginName: 'demo', pluginId: 'bad' })).ok).toBe(
      false,
    );
    expect(wire.fetch).not.toHaveBeenCalled();
  });

  it('surfaces ownerChanged on HTTP 409', async () => {
    wire.fetch.mockResolvedValueOnce(
      Response.json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: 'Owner changed' }, { status: 409 }),
    );
    const result = await discoverMcpServer('repo-1', 'prod', 'linear', OWNER);
    expect(result).toEqual({ ok: false, ownerChanged: true, error: 'Owner changed' });
  });
});

describe('checkPluginServerEnvironment', () => {
  it('validates response identity guards after discover', async () => {
    const discoverServer = vi.fn().mockResolvedValueOnce({
      ok: true,
      value: catalogOf([{ ...baseServer, pluginOwner: OTHER_OWNER }]),
    });
    const result = await checkPluginServerEnvironment({
      repositoryId: 'repo-1',
      environment: { id: 'prod', label: 'Production' },
      serverName: 'linear',
      expectedPluginOwner: OWNER,
      discoverServer,
    });
    expect(discoverServer).toHaveBeenCalledWith('repo-1', 'prod', 'linear', OWNER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.ownerChanged).toBe(true);
  });

  it('returns evaluated per-environment auth on verified discover response', async () => {
    const discoverServer = vi.fn().mockResolvedValueOnce({
      ok: true,
      value: catalogOf([
        {
          ...baseServer,
          state: 'connected',
          signIn: {
            environmentId: 'prod',
            grant: {
              environmentId: 'prod',
              verifiedIdentity: { subject: 'alex@acme.example', issuer: 'linear.app' },
            },
          },
        },
      ]),
    });
    const result = await checkPluginServerEnvironment({
      repositoryId: 'repo-1',
      environment: { id: 'prod', label: 'Production' },
      serverName: 'linear',
      expectedPluginOwner: OWNER,
      discoverServer,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.savedAuth.state).toBe('saved-direct');
      expect(result.value.connection.state).toBe('connected');
      expect(result.value.account.kind).toBe('verified');
    }
  });
});
