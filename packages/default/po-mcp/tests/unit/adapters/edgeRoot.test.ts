import fs from 'node:fs';
import os from 'node:os';

import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_ENVIRONMENT_MCP_ADMIN_CONTRACT, type McpVault } from '@agimon-ai/po-vault';
import { Effect, Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { buildMcpHostRoot } from '../../../src/extensions/(backend)/_lib/hostRoot.edge';
import { mcpSecretVaultKey } from '../../../src/services/mcpSecrets';
import { path } from '../../hostPath';
import { createMcpVault } from '../../mcpVault';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** Just enough of a level for the root: a host scope name, and a server scope that resolves `po/fs` and a vault on demand. */
function pluginFor(scope: 'host' | 'workspace' | 'session') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-edge-root-'));
  directories.push(home);
  const hostFs = createNodePlatform().env(home);
  const bound: { vault: McpVault | undefined } = { vault: undefined };
  const serverScope = {
    resolve: (contract: unknown) =>
      contract === PO_ENVIRONMENT_MCP_ADMIN_CONTRACT ? bound.vault : contract === PO_FS_CONTRACT ? hostFs : undefined,
  };
  const build = () =>
    Effect.runPromise(
      buildMcpHostRoot.pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, { scope } as never),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, serverScope as never),
      ),
    );
  return { build, home, bound };
}

const apiContext = (scope: 'host' | 'workspace', home: string) =>
  ({ scope, onNotice: () => undefined, homeDirectory: home, environment: {} }) as const;

describe('the edge host root', () => {
  it.each(['host', 'workspace'] as const)(
    'mounts a hub API that saves approval through the host filesystem at the %s scope',
    async (scope) => {
      const { build, home } = pluginFor(scope);
      const { hubApi, settings } = await build();
      expect(hubApi?.basePath).toBe('mcp');
      expect(settings.autoApprove()).toBe(false);

      const handler = hubApi!.start(apiContext(scope, home));
      const saved = await handler.fetch(
        new Request('http://po.test/settings', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoApproveDestructiveTools: true }),
        }),
      );

      expect(saved.status).toBe(200);
      expect(settings.autoApprove()).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(home, '.po', 'mcp-settings.json'), 'utf8'))).toEqual({
        autoApproveDestructiveTools: true,
      });
      handler.close();
    },
  );

  it('builds real settings but no hub API inside a session, and fails closed on an unreadable file', async () => {
    const { build, home } = pluginFor('session');
    const root = { value: await build() };
    expect(root.value.hubApi).toBeUndefined();
    const file = path.join(home, '.po', 'mcp-settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ nope');

    await expect(root.value.settings.load(file)).rejects.toThrow('not valid JSON');
    expect(root.value.settings.autoApprove()).toBe(false);

    fs.writeFileSync(file, JSON.stringify({ autoApproveDestructiveTools: true }));
    expect(await root.value.settings.load(file)).toBe(true);
  });

  it('resolves the vault from the server scope on each request, so one bound after mount is used', async () => {
    const { build, home, bound } = pluginFor('host');
    const root = { value: await build() };
    const handler = root.value.hubApi!.start(apiContext('host', home));
    const post = () =>
      handler.fetch(
        new Request('http://po.test/servers', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            scope: 'host',
            name: 'docs',
            entry: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer abc' } },
            secretFields: ['Authorization'],
          }),
        }),
      );

    expect((await post()).status).toBe(503);
    bound.vault = createMcpVault();
    expect((await post()).status).toBe(201);
    expect((await bound.vault.secrets.get(mcpSecretVaultKey('user', 'docs-Authorization')))?.value).toMatchObject({
      value: 'Bearer abc',
    });
    handler.close();
  });
});
