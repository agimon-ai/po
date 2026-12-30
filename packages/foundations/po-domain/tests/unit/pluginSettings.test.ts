import fs from 'node:fs';
import os from 'node:os';

import { resolvePluginEntriesAsync } from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectPluginArchive, installPluginArchive } from '../../src/services/pluginArchive';
import {
  addPluginsToDomain,
  createDomain,
  deleteDomain,
  deletePlugin,
  describePlugin,
  type PluginSettingsHost,
  readPluginSettings,
  removePluginFromDomain,
  setPluginEnabled,
} from '../../src/services/pluginSettings';
import { storedZip } from '../fixtures/zipArchive';

const path = createNodePlatform().path;

const NOTES_ARCHIVE = storedZip([
  {
    name: 'notes/.claude-plugin/plugin.json',
    data: '{"name":"notes","version":"0.3.0","description":"Meeting notes."}',
  },
  { name: 'notes/skills/summarize/SKILL.md', data: '---\nname: summarize-meeting\ndescription: x\n---\nBody' },
  { name: 'notes/skills/unparsed/SKILL.md', data: '---\nname: [\n---\nBody' },
  { name: 'notes/.mcp.json', data: '{"mcpServers":{"notion":{"command":"npx"}}}' },
  { name: 'notes/hooks/hooks.json', data: '{"hooks":{"Stop":[],"PreToolUse":[]}}' },
  { name: '__MACOSX/notes/._plugin.json', data: 'ignored' },
]);

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function home(domainsYaml?: string): PluginSettingsHost & { root: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-plugin-settings-')));
  temporaries.push(root);
  if (domainsYaml !== undefined) {
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(root, '.po', 'domains.yaml'), domainsYaml);
  }
  const platform = createNodePlatform();
  return {
    root,
    homeDirectory: root,
    path: platform.path,
    readOrigin: async () => 'https://market.example',
    fs: platform.env(root),
  };
}

function domainsYaml(host: { root: string }): string {
  return fs.readFileSync(path.join(host.root, '.po', 'domains.yaml'), 'utf8');
}

describe('plugin settings', () => {
  it('keeps hook counts when MCP metadata is malformed', async () => {
    const host = home();
    fs.writeFileSync(path.join(host.root, '.mcp.json'), 'private-invalid-json');
    fs.mkdirSync(path.join(host.root, 'hooks'));
    fs.writeFileSync(path.join(host.root, 'hooks/hooks.json'), '{"hooks":{"Stop":[]}}');
    expect(await describePlugin(host, host.root, false)).toEqual({ skills: [], mcpServers: [], hooks: 1 });
  });

  it('previews an upload without keeping anything', async () => {
    const host = home();
    const preview = await inspectPluginArchive(host, NOTES_ARCHIVE);
    expect(preview.plugin).toMatchObject({
      name: 'notes',
      version: '0.3.0',
      skills: ['summarize-meeting', 'unparsed'],
      mcpServers: ['notion'],
      hooks: 2,
    });
    expect(preview.destination).toBe(path.join(host.root, '.po', 'plugins', 'notes'));
    expect(fs.existsSync(preview.destination)).toBe(false);
    expect(fs.readdirSync(path.join(host.root, '.po', 'plugin-uploads'))).toEqual([]);
  });

  it('keeps local ZIP package metadata and deflated payload bytes unchanged', async () => {
    const host = home();
    const packageJson = '{"scripts":{"install":"must not execute"},"main":"index.js"}';
    const payload = 'local ZIP bytes\n'.repeat(2048);
    await installPluginArchive(
      host,
      storedZip([
        { name: 'notes/.claude-plugin/plugin.json', data: '{"name":"notes","version":"1.0.0"}' },
        { name: 'notes/package.json', data: packageJson, deflate: true },
        { name: 'notes/README.md', data: payload, deflate: true },
      ]),
      [],
      undefined,
    );
    const destination = path.join(host.root, '.po', 'plugins', 'notes');
    expect(fs.readFileSync(path.join(destination, 'package.json'), 'utf8')).toBe(packageJson);
    expect(fs.readFileSync(path.join(destination, 'README.md'), 'utf8')).toBe(payload);
  });

  it('installs an upload standalone, then moves it through a domain and its switch', async () => {
    const host = home('# my domains\ndomains:\n  coding:\n    description: Code\n    plugins: []\n');
    let view = await installPluginArchive(host, NOTES_ARCHIVE, [], undefined);
    expect(view.plugins).toEqual([
      expect.objectContaining({ name: 'notes', enabled: true, domains: [], deletable: true }),
    ]);
    expect(domainsYaml(host)).toContain('# my domains');
    expect(domainsYaml(host)).toContain('standalone: [ notes ]');
    // Standalone and on: a session with no domain selected loads it.
    const sessionEntries = await resolvePluginEntriesAsync(
      host.fs,
      host.root,
      [],
      [],
      BACKGROUND_CONTEXT,
      host.root,
      undefined,
      undefined,
      host.path,
    );
    expect(sessionEntries.map((entry) => entry.name)).toEqual(['notes']);

    view = await addPluginsToDomain(host, 'coding', ['notes']);
    expect(view.plugins[0]).toMatchObject({ domains: ['coding'], enabled: true });
    expect(domainsYaml(host)).not.toContain('standalone');

    view = await setPluginEnabled(host, 'notes', false);
    expect(view.plugins[0]?.enabled).toBe(false);
    expect(
      await resolvePluginEntriesAsync(
        host.fs,
        host.root,
        ['coding'],
        [],
        BACKGROUND_CONTEXT,
        host.root,
        undefined,
        undefined,
        host.path,
      ),
    ).toEqual([]);

    view = await setPluginEnabled(host, 'notes', true);
    expect(view.plugins[0]?.enabled).toBe(true);

    view = await removePluginFromDomain(host, 'coding', 'notes');
    expect(view.plugins[0]).toMatchObject({ domains: [], enabled: false });

    await expect(installPluginArchive(host, NOTES_ARCHIVE, [], undefined)).rejects.toMatchObject({ status: 409 });

    view = await deletePlugin(host, 'notes');
    expect(view.plugins).toEqual([]);
    expect(fs.existsSync(path.join(host.root, '.po', 'plugins', 'notes'))).toBe(false);
  });

  it('creates a domain for an upload and deletes a domain with its default and alias mentions', async () => {
    const host = home('defaultDomains: [coding]\naliases:\n  work: [coding]\ndomains:\n  coding:\n    plugins: []\n');
    let view = await installPluginArchive(host, NOTES_ARCHIVE, ['coding'], 'writing');
    expect(view.domains.map((domain) => domain.name)).toEqual(['coding', 'writing']);
    expect(view.plugins[0]?.domains).toEqual(['coding', 'writing']);

    await expect(createDomain(host, 'writing', undefined)).rejects.toMatchObject({ status: 409 });
    await expect(createDomain(host, 'two words', undefined)).rejects.toMatchObject({ status: 400 });
    view = await createDomain(host, 'research', 'Reading papers');
    expect(view.domains.find((domain) => domain.name === 'research')).toEqual({
      name: 'research',
      description: 'Reading papers',
      plugins: [],
    });

    view = await deleteDomain(host, 'coding');
    expect(view.domains.map((domain) => domain.name)).toEqual(['research', 'writing']);
    expect(domainsYaml(host)).not.toMatch(/\bcoding\b/u);
  });

  it.each([
    ['a path that climbs out', storedZip([{ name: '../evil.txt', data: 'x' }])],
    [
      'a symbolic link',
      storedZip([
        { name: 'p/.codex-plugin/plugin.json', data: '{"name":"p"}' },
        { name: 'p/link', data: '/etc/passwd', mode: 0o120777 },
      ]),
    ],
    ['no manifest', storedZip([{ name: 'p/readme.md', data: 'hello' }])],
    ['a file that is not a zip', new TextEncoder().encode('not a zip')],
  ])('refuses an archive with %s', async (_label, archive) => {
    const host = home();
    await expect(inspectPluginArchive(host, archive)).rejects.toMatchObject({ status: 422 });
    expect(fs.existsSync(path.join(host.root, '.po', 'plugins'))).toBe(false);
  });

  it('turns a plugin it did not upload off instead of deleting it', async () => {
    const host = home('plugins:\n  entries:\n    local: tools/local\n');
    fs.mkdirSync(path.join(host.root, '.po', 'tools', 'local'), { recursive: true });
    await expect(deletePlugin(host, 'local')).rejects.toMatchObject({ status: 409 });
    expect((await readPluginSettings(host)).plugins[0]).toMatchObject({
      name: 'local',
      deletable: false,
      enabled: false,
    });
    expect((await setPluginEnabled(host, 'local', true)).plugins[0]?.enabled).toBe(true);
  });

  it("edits a workspace's own domains over the computer's, leaving the computer's file alone", async () => {
    const host = home('domains:\n  coding:\n    description: Code\n    plugins: []\n');
    await installPluginArchive(host, NOTES_ARCHIVE, [], undefined);
    const hostYaml = domainsYaml(host);
    const repo = path.join(host.root, 'repo');
    fs.mkdirSync(repo);
    const workspace: PluginSettingsHost = { ...host, workspaceRoot: repo };
    const workspaceYaml = () => fs.readFileSync(path.join(repo, '.po', 'domains.yaml'), 'utf8');
    const loads = async (root: string, domains: string[]) =>
      (
        await resolvePluginEntriesAsync(
          host.fs,
          root,
          domains,
          [],
          BACKGROUND_CONTEXT,
          host.root,
          undefined,
          undefined,
          host.path,
        )
      ).map((entry) => entry.name);

    // The workspace sees the computer's domains and plugins, and cannot delete an upload.
    expect(await readPluginSettings(workspace)).toMatchObject({
      domains: [{ name: 'coding' }],
      plugins: [{ name: 'notes', enabled: true, deletable: false }],
    });

    // Its own domain lands in its own file.
    let view = await createDomain(workspace, 'research', undefined);
    view = await addPluginsToDomain(workspace, 'research', ['notes']);
    expect(view.plugins[0]?.domains).toEqual(['research']);
    expect(await loads(repo, ['research'])).toEqual(['notes']);
    await expect(loads(host.root, ['research'])).rejects.toThrow();

    // Editing an inherited domain takes a copy; the computer's stays empty.
    view = await addPluginsToDomain(workspace, 'coding', ['notes']);
    expect(view.plugins[0]?.domains).toEqual(['coding', 'research']);
    expect(workspaceYaml()).toContain('description: Code');
    expect((await readPluginSettings(host)).plugins[0]?.domains).toEqual([]);

    // Off here is off in this workspace only, though the computer has it standalone.
    view = await setPluginEnabled(workspace, 'notes', false);
    expect(view.plugins[0]?.enabled).toBe(false);
    expect(await loads(repo, ['research'])).toEqual([]);
    expect(await loads(host.root, [])).toEqual(['notes']);
    expect((await setPluginEnabled(workspace, 'notes', true)).plugins[0]?.enabled).toBe(true);

    // The computer's own domain is not the workspace's to delete; its copy and its own are.
    await deleteDomain(workspace, 'research');
    await deleteDomain(workspace, 'coding');
    await expect(deleteDomain(workspace, 'coding')).rejects.toMatchObject({ status: 409 });
    expect((await readPluginSettings(workspace)).domains.map((domain) => domain.name)).toEqual(['coding']);
    expect(domainsYaml(host)).toBe(hostYaml);

    // Deleting the upload on the computer clears the workspace's mentions, so its sessions still load.
    await createDomain(workspace, 'research', undefined);
    await addPluginsToDomain(workspace, 'research', ['notes']);
    await setPluginEnabled(workspace, 'notes', false);
    await deletePlugin({ ...host, workspaceRoots: [repo, path.join(host.root, 'no-such-repo')] }, 'notes');
    expect(workspaceYaml()).not.toContain('notes');
    expect(await loads(repo, ['research'])).toEqual([]);
  });
});
