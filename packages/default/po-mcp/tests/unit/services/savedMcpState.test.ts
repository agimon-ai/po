import fs from 'node:fs';
import os from 'node:os';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { MCP_SETTINGS_FILE } from '../../../src/services/mcpHostSettings';
import { readSavedMcpState } from '../../../src/services/savedMcpState';
import { path } from '../../hostPath';

const directories: string[] = [];
const DOCS = {
  type: 'http',
  url: 'https://docs.example.com/mcp',
  headers: { Authorization: 'Bearer ${vault:docs-Authorization}' },
};

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** A host home with Po's directory in it, read through the same filesystem seam the Worker's Durable Object gives. */
function fixture(environment: Readonly<Record<string, string | undefined>> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-saved-state-'));
  directories.push(home);
  const poHome = environment.PO_HOME ?? path.join(home, '.po');
  fs.mkdirSync(poHome, { recursive: true });
  const text = (document: unknown) => (typeof document === 'string' ? document : JSON.stringify(document));
  return {
    read: () => readSavedMcpState(createNodePlatform().env(home), { homeDirectory: home, environment }, path),
    writeServers: (document: unknown) => fs.writeFileSync(path.join(poHome, 'mcp.json'), text(document)),
    writeSettings: (document: unknown) => fs.writeFileSync(path.join(poHome, MCP_SETTINGS_FILE), text(document)),
  };
}

describe('readSavedMcpState', () => {
  it('reports nothing saved, with approval off, when neither file exists', async () => {
    const { read } = fixture();

    expect(await read()).toEqual({
      autoApproveDestructiveTools: false,
      servers: [],
      skipped: [],
      revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
  });

  it('hands a session the remote servers with their raw headers, and the saved approval flag', async () => {
    const { read, writeServers, writeSettings } = fixture();
    writeServers({ mcpServers: { plain: { type: 'http', url: 'https://plain.example.com/mcp' }, docs: DOCS } });
    writeSettings({ autoApproveDestructiveTools: true });

    const state = await read();

    // Sorted by name; `${vault:...}` stays a reference, which the session resolves from its own vault.
    expect(state.servers).toEqual([
      { name: 'docs', url: DOCS.url, headers: DOCS.headers },
      { name: 'plain', url: 'https://plain.example.com/mcp', headers: {} },
    ]);
    expect(state.skipped).toEqual([]);
    expect(state.autoApproveDestructiveTools).toBe(true);
  });

  it('skips what this host cannot run and says why, never dropping it silently', async () => {
    const { read, writeServers } = fixture();
    writeServers({
      mcpServers: {
        docs: DOCS,
        local: { command: 'npx', args: ['-y', 'some-server'], env: { TOKEN: 'secret' } },
        'bad name!': { type: 'http', url: 'https://bad.example.com/mcp' },
        broken: 'not a definition',
        // Po's own proxy wrapper entry is stripped everywhere, so it is neither a server nor a skip.
        'mcp-proxy': { command: 'po', args: ['mcp'] },
      },
    });

    const state = await read();

    expect(state.servers.map((server) => server.name)).toEqual(['docs']);
    expect(state.skipped).toEqual([
      { name: 'bad name!', reason: 'Use letters, numbers, dashes or underscores.' },
      { name: 'broken', reason: 'This entry is not a server definition.' },
      { name: 'local', reason: 'Local command servers cannot run on this host.' },
    ]);
    expect(JSON.stringify(state)).not.toContain('secret');
  });

  it.each([
    ['a string', { autoApproveDestructiveTools: 'yes' }],
    ['a number', { autoApproveDestructiveTools: 1 }],
    ['missing', { other: true }],
  ])(
    'keeps approval off when the saved flag is %s, since only a literal true lifts the prompt',
    async (_name, saved) => {
      const { read, writeSettings } = fixture();
      writeSettings(saved);

      expect((await read()).autoApproveDestructiveTools).toBe(false);
    },
  );

  it.each([
    [
      'mcp.json is not JSON',
      (host: ReturnType<typeof fixture>) => host.writeServers('{ nope'),
      'mcp.json is not valid JSON.',
    ],
    [
      'mcp.json is not an object',
      (host: ReturnType<typeof fixture>) => host.writeServers('[]'),
      'mcp.json must hold a JSON object.',
    ],
    [
      'mcpServers is not an object',
      (host: ReturnType<typeof fixture>) => host.writeServers({ mcpServers: [] }),
      'mcpServers in mcp.json must be an object.',
    ],
    [
      'mcp-settings.json is not JSON',
      (host: ReturnType<typeof fixture>) => host.writeSettings('{ nope'),
      `${MCP_SETTINGS_FILE} is not valid JSON.`,
    ],
  ])('refuses rather than answering empty when %s', async (_name, corrupt, message) => {
    const host = fixture();
    corrupt(host);

    await expect(host.read()).rejects.toThrow(message);
  });

  it('changes its revision when the saved servers or the flag change, and only then', async () => {
    const { read, writeServers, writeSettings } = fixture();
    const empty = (await read()).revision;
    expect((await read()).revision).toBe(empty);

    writeServers({ mcpServers: { docs: DOCS } });
    const withDocs = (await read()).revision;
    expect(withDocs).not.toBe(empty);

    writeSettings({ autoApproveDestructiveTools: true });
    const approved = (await read()).revision;
    expect(approved).not.toBe(withDocs);

    // Keys no session reads, and entries no session can use, are not a change.
    writeSettings({ autoApproveDestructiveTools: true, theme: 'dark' });
    writeServers({ mcpServers: { local: { command: 'npx' }, docs: DOCS } });
    expect((await read()).revision).toBe(approved);

    writeServers({ mcpServers: { docs: { ...DOCS, headers: { Authorization: 'Bearer ${vault:other}' } } } });
    expect((await read()).revision).not.toBe(approved);
  });

  it('reads the files the hub API writes: under PO_HOME when the host admits one', async () => {
    const elsewhere = path.join(os.tmpdir(), `po-mcp-saved-home-${process.pid}-${Date.now()}`);
    directories.push(elsewhere);
    const { read, writeServers } = fixture({ PO_HOME: elsewhere });
    writeServers({ mcpServers: { docs: DOCS } });

    expect((await read()).servers.map((server) => server.name)).toEqual(['docs']);
  });
});
