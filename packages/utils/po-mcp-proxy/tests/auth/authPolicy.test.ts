import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CALLBACK_PORT_SPAN,
  createOAuthProvider,
  DEFAULT_CALLBACK_PORT,
  FileTokenStore,
  MemoryTokenStore,
  resolveAuthScheme,
  resolveBearerToken,
  resolveCallbackPort,
  workspaceCallbackPort,
} from '../../src/auth';
import { createNodeProxyHost } from '../../src/bin/nodeHost';
import type { McpHttpConfig } from '../../src/types';
import { resolveWorkspaceRoot } from '../../src/utils';

const host = createNodeProxyHost();

const url = 'https://api.example.test/mcp';

function httpConfig(overrides: Partial<McpHttpConfig> = {}): McpHttpConfig {
  return { url, ...overrides };
}

describe('auth scheme resolution', () => {
  it('defaults to oauth for a bare URL server', () => {
    expect(resolveAuthScheme(httpConfig())).toBe('oauth');
  });

  it('treats configured headers as an operator-supplied credential', () => {
    expect(resolveAuthScheme(httpConfig({ headers: { 'X-Api-Key': 'k' } }))).toBe('none');
    expect(resolveAuthScheme(httpConfig({ headers: { Authorization: 'Bearer t' } }))).toBe('none');
  });

  it('keeps oauth when headers carry no credential', () => {
    expect(resolveAuthScheme(httpConfig({ headers: { 'x-posthog-mcp-consumer': 'plugin' } }))).toBe('oauth');
  });

  it('uses bearer when a token is configured', () => {
    expect(resolveAuthScheme(httpConfig({ bearerToken: 't' }))).toBe('bearer');
    expect(resolveAuthScheme(httpConfig({ bearerTokenEnv: 'TOKEN_VAR' }))).toBe('bearer');
  });

  it('honours an explicit auth mode over inference', () => {
    expect(resolveAuthScheme(httpConfig({ auth: 'oauth', headers: { 'X-Api-Key': 'k' } }))).toBe('oauth');
    expect(resolveAuthScheme(httpConfig({ auth: 'bearer' }))).toBe('bearer');
  });

  it('disables auth when auth is false', () => {
    expect(resolveAuthScheme(httpConfig({ auth: false }))).toBe('none');
  });

  it('disables oauth when oauth is false', () => {
    expect(resolveAuthScheme(httpConfig({ oauth: false }))).toBe('none');
  });

  it('still allows a bearer token when oauth is disabled', () => {
    expect(resolveAuthScheme(httpConfig({ oauth: false, bearerTokenEnv: 'TOKEN_VAR' }))).toBe('bearer');
  });
});

describe('bearer token resolution', () => {
  const ENV_VAR = 'MCP_PROXY_TEST_TOKEN';

  beforeEach(() => {
    delete process.env[ENV_VAR];
  });

  afterEach(() => {
    delete process.env[ENV_VAR];
  });

  it('reads the environment variable when configured', () => {
    process.env[ENV_VAR] = 'from-env';
    expect(resolveBearerToken(httpConfig({ bearerTokenEnv: ENV_VAR }), host)).toBe('from-env');
  });

  it('returns undefined when the configured variable is unset', () => {
    expect(resolveBearerToken(httpConfig({ bearerTokenEnv: ENV_VAR }), host)).toBeUndefined();
  });

  it('prefers the environment variable over a literal token', () => {
    process.env[ENV_VAR] = 'from-env';
    expect(resolveBearerToken(httpConfig({ bearerToken: 'literal', bearerTokenEnv: ENV_VAR }), host)).toBe('from-env');
  });
});

describe('callback port selection', () => {
  const WORKSPACE = '/workspace/repo';

  it('derives a port from the workspace for a dynamically registered client', async () => {
    // An OS-assigned port would change every run, so the redirect URI registered with
    // the authorization server would stop matching and the stored client_id would be
    // rejected on the second start.
    expect(await resolveCallbackPort(httpConfig(), WORKSPACE, host)).toBe(workspaceCallbackPort(WORKSPACE, host));
  });

  it('derives a port from the workspace when a client id is pre-registered', async () => {
    expect(await resolveCallbackPort(httpConfig({ oauth: { clientId: 'abc' } }), WORKSPACE, host)).toBe(
      workspaceCallbackPort(WORKSPACE, host),
    );
  });

  it('honours the port from an explicit redirect URI', async () => {
    expect(
      await resolveCallbackPort(
        httpConfig({ oauth: { redirectUri: 'http://127.0.0.1:5599/callback' } }),
        WORKSPACE,
        host,
      ),
    ).toBe(5599);
  });

  it('falls back to the workspace port when the redirect URI names none', async () => {
    expect(
      await resolveCallbackPort(httpConfig({ oauth: { redirectUri: 'http://127.0.0.1/callback' } }), WORKSPACE, host),
    ).toBe(workspaceCallbackPort(WORKSPACE, host));
  });
});

/**
 * The listener is process-wide and its port honoured strictly, so one machine-wide
 * default lets the first checkout to authorize lock out every other one.
 */
describe('workspaceCallbackPort', () => {
  it('returns the same port for a workspace every time', () => {
    expect(workspaceCallbackPort('/workspace/repo', host)).toBe(workspaceCallbackPort('/workspace/repo', host));
  });

  it('separates two checkouts of one repository', () => {
    expect(workspaceCallbackPort('/workspace/repo', host)).not.toBe(
      workspaceCallbackPort('/workspace/repo-worktree/wu-59', host),
    );
  });

  it('stays inside the advertised range', () => {
    for (const root of ['/a', '/b/c', '/workspace/repo', '/workspace/repo-worktree/wu-62', '~/x/y/z']) {
      const port = workspaceCallbackPort(root, host);
      expect(port).toBeGreaterThanOrEqual(DEFAULT_CALLBACK_PORT);
      expect(port).toBeLessThan(DEFAULT_CALLBACK_PORT + CALLBACK_PORT_SPAN);
    }
  });
});

describe('createOAuthProvider', () => {
  it('returns undefined for servers that do not use oauth', async () => {
    expect(
      await createOAuthProvider({
        serverName: 'api',
        config: httpConfig({ auth: false }),
        store: new MemoryTokenStore(),
      }),
    ).toBeUndefined();
  });

  it('builds a provider for an oauth server', async () => {
    const provider = await createOAuthProvider({
      serverName: 'api',
      config: httpConfig(),
      store: new MemoryTokenStore(),
      host,
    });

    expect(provider).toBeDefined();
    expect(provider?.clientMetadata.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  it('derives the same redirect URI on every run in a workspace, so a stored registration stays valid', async () => {
    // Dynamic registration persists the redirect URI it was given. A provider built in a
    // later run must present the identical one or the authorization server rejects it.
    // Stability is per workspace, not per machine: a sibling checkout deliberately gets
    // its own port, and re-registers against it.
    const first = await createOAuthProvider({
      serverName: 'api',
      config: httpConfig(),
      store: new FileTokenStore(undefined, host),
      host,
    });
    const second = await createOAuthProvider({
      serverName: 'api',
      config: httpConfig(),
      store: new FileTokenStore(undefined, host),
      host,
    });

    expect(first?.redirectUrl).toBe(
      `http://127.0.0.1:${workspaceCallbackPort(await resolveWorkspaceRoot(undefined, host), host)}/callback`,
    );
    expect(second?.redirectUrl).toBe(first?.redirectUrl);
  });

  it('advertises the client_credentials grant and no redirect for that flow', async () => {
    const provider = await createOAuthProvider({
      serverName: 'api',
      config: httpConfig({ oauth: { grantType: 'client_credentials' } }),
      store: new MemoryTokenStore(),
      host,
    });

    expect(provider?.redirectUrl).toBeUndefined();
    expect(provider?.clientMetadata.grant_types).toEqual(['client_credentials']);
    expect(provider?.clientMetadata.redirect_uris).toEqual([]);
  });
});
