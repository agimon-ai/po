import fs from 'node:fs';
import os from 'node:os';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { McpVault } from '@agimon-ai/po-vault';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VAULT_UNAVAILABLE } from '../../../src/constants/mcp';
import { createMcpHostServers } from '../../../src/services/mcpHostServers';
import { mcpSecretVaultKey } from '../../../src/services/mcpSecrets';
import { mcpServerRevision, parseMcpServerAddition } from '../../../src/services/mcpServerConfig';
import { path } from '../../hostPath';
import { createMcpVault } from '../../mcpVault';

const LABEL = 'your personal MCP config';
const REMOTE = { type: 'http' as const, url: 'https://example.test/mcp', headers: { Authorization: 'Bearer abc' } };
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function addition(name: string, entry: unknown, trusted = false) {
  const parsed = parseMcpServerAddition(name, entry, trusted);
  if (!parsed.ok) throw new Error(`Invalid fixture: ${parsed.error}`);
  return parsed.value;
}

function fixture(options: { vault?: McpVault | undefined } = { vault: createMcpVault() }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-host-servers-'));
  directories.push(directory);
  const file = path.join(directory, 'config', 'mcp.json');
  const servers = createMcpHostServers({
    path,
    fs: () => createNodePlatform().env(directory),
    vault: () => options.vault,
  });
  return { directory, file, servers, vault: options.vault };
}

const readServers = (file: string) =>
  (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers;

describe('mcpHostServers', () => {
  it('lists nothing for a missing file, then adds a remote server and lists it as writable', async () => {
    const { file, servers } = fixture();
    expect(await servers.list(file, LABEL)).toEqual({ ok: true, value: [] });

    expect(await servers.add(file, LABEL, addition('docs', REMOTE))).toEqual({ ok: true, value: undefined });

    const listed = await servers.list(file, LABEL);
    expect(listed).toEqual({
      ok: true,
      value: [
        {
          name: 'docs',
          kind: 'remote',
          target: 'https://example.test/mcp',
          management: {
            owner: 'host',
            target: 'https://example.test/mcp',
            kind: 'remote',
            canEdit: true,
            canRemove: true,
            revision: mcpServerRevision(REMOTE),
          },
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain('Bearer abc');
  });

  it('refuses a duplicate name and a broken file without changing either', async () => {
    const { file, servers } = fixture();
    await servers.add(file, LABEL, addition('docs', REMOTE));
    const saved = fs.readFileSync(file, 'utf8');
    const duplicate = await servers.add(file, LABEL, addition('docs', { type: 'http', url: 'https://other.test/mcp' }));
    expect(duplicate).toMatchObject({ ok: false, status: 409 });
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);

    fs.writeFileSync(file, '{ nope');
    expect(await servers.add(file, LABEL, addition('later', REMOTE))).toMatchObject({ ok: false, status: 409 });
    expect(await servers.list(file, LABEL)).toMatchObject({ ok: false, status: 409 });
    expect(fs.readFileSync(file, 'utf8')).toBe('{ nope');
  });

  it('does not read a file it cannot open as an empty list', async () => {
    const { file, servers } = fixture();
    fs.mkdirSync(file, { recursive: true });
    await expect(servers.list(file, LABEL)).rejects.toThrow();
    await expect(servers.add(file, LABEL, addition('docs', REMOTE))).rejects.toThrow();
  });

  it('needs the host filesystem', async () => {
    const servers = createMcpHostServers({ path, fs: () => undefined, vault: () => undefined });
    await expect(servers.list('/nowhere/mcp.json', LABEL)).rejects.toThrow('host filesystem');
    await expect(servers.add('/nowhere/mcp.json', LABEL, addition('docs', REMOTE))).rejects.toThrow('host filesystem');
  });

  it('keeps both servers when two adds run at once', async () => {
    const { file, servers } = fixture();
    const results = await Promise.all([
      servers.add(file, LABEL, addition('first', REMOTE)),
      servers.add(file, LABEL, addition('second', { type: 'http', url: 'https://second.test/mcp' })),
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(Object.keys(readServers(file)).sort()).toEqual(['first', 'second']);
  });

  it('stores secrets in the vault before the config, bound to the person scope', async () => {
    const { file, servers, vault } = fixture();
    const prepared = {
      name: 'docs',
      entry: { type: 'http' as const, url: REMOTE.url, headers: { Authorization: '${vault:docs-Authorization}' } },
    };
    const write = { name: 'docs-Authorization', value: 'Bearer abc', boundTo: { origin: 'https://example.test' } };

    expect(await servers.add(file, LABEL, prepared, { scope: 'user', writes: [write] })).toEqual({
      ok: true,
      value: undefined,
    });

    expect(fs.readFileSync(file, 'utf8')).not.toContain('Bearer abc');
    expect((await vault!.secrets.get(mcpSecretVaultKey('user', write.name)))?.value).toEqual({
      value: 'Bearer abc',
      boundTo: { origin: 'https://example.test' },
    });
  });

  it('refuses secrets without a vault and writes nothing', async () => {
    const { file, servers } = fixture({ vault: undefined });
    const write = { name: 'docs-Authorization', value: 'x', boundTo: { origin: 'https://example.test' } };
    await expect(
      servers.add(file, LABEL, addition('docs', REMOTE), { scope: 'user', writes: [write] }),
    ).rejects.toThrow(VAULT_UNAVAILABLE);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('undoes the vault writes when the config cannot be written', async () => {
    const { directory, file, vault } = fixture();
    const stored = vi.spyOn(vault!.secrets, 'put');
    // Reads and the temporary write succeed; only moving the file into place fails, after the secrets are stored.
    const hostFs = createNodePlatform().env(directory);
    const failingFs = new Proxy(hostFs, {
      get: (target, property) =>
        property === 'renameFile'
          ? async () => ({ ok: false, error: { code: 'io_error', message: 'disk full' } })
          : Reflect.get(target, property),
    });
    const servers = createMcpHostServers({ path, fs: () => failingFs, vault: () => vault });
    const write = { name: 'docs-Authorization', value: 'Bearer abc', boundTo: { origin: 'https://example.test' } };

    await expect(
      servers.add(file, LABEL, addition('docs', REMOTE), { scope: 'user', writes: [write] }),
    ).rejects.toThrow();

    // The secret really was stored first, so its absence now is the undo and not a failure before it was written.
    expect(stored).toHaveBeenCalledOnce();
    expect(fs.existsSync(file)).toBe(false);
    expect(await vault!.secrets.get(mcpSecretVaultKey('user', write.name))).toBeUndefined();
  });

  describe('mutate', () => {
    it('removes one entry by its revision and reports that another definition is possible', async () => {
      const { file, servers } = fixture();
      await servers.add(file, LABEL, addition('docs', REMOTE));
      await servers.add(file, LABEL, addition('other', { type: 'http', url: 'https://other.test/mcp' }));

      expect(await servers.mutate(file, LABEL, 'docs', mcpServerRevision(REMOTE))).toEqual({
        ok: true,
        value: 'possible',
      });
      expect(Object.keys(readServers(file))).toEqual(['other']);
    });

    it('leaves a file that is not JSON alone', async () => {
      const { file, servers } = fixture();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{ nope');

      expect(await servers.mutate(file, LABEL, 'docs', mcpServerRevision(REMOTE))).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(fs.readFileSync(file, 'utf8')).toBe('{ nope');
    });

    it('leaves the file alone when the revision is stale', async () => {
      const { file, servers } = fixture();
      await servers.add(file, LABEL, addition('docs', REMOTE));
      const saved = fs.readFileSync(file, 'utf8');

      expect(await servers.mutate(file, LABEL, 'docs', 'f'.repeat(64))).toMatchObject({ ok: false, status: 409 });
      expect(fs.readFileSync(file, 'utf8')).toBe(saved);
    });

    it('edits headers in place and refuses a new endpoint', async () => {
      const { file, servers } = fixture();
      await servers.add(file, LABEL, addition('docs', REMOTE));
      const edited = { type: 'http', url: REMOTE.url, headers: { 'X-Team': 'blue' } };

      expect(await servers.mutate(file, LABEL, 'docs', mcpServerRevision(REMOTE), addition('docs', edited))).toEqual({
        ok: true,
        value: 'none',
      });
      expect(readServers(file).docs).toEqual({
        type: 'http',
        url: REMOTE.url,
        headers: { Authorization: 'Bearer abc', 'X-Team': 'blue' },
      });

      const moved = addition('docs', { type: 'http', url: 'https://elsewhere.test/mcp' });
      const revision = mcpServerRevision(readServers(file).docs);
      expect(await servers.mutate(file, LABEL, 'docs', revision, moved)).toMatchObject({ ok: false, status: 409 });
    });
  });
});
