import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSettingsApi } from '../src/services/settingsApi';
import type { RepositorySettingsView, SettingsWireConfigView } from '../src/types/settings';

/**
 * The host sees nothing under this root: every file the mounts read lives behind the injected FileSystem, which maps
 * the root onto a temporary directory. A read that bypasses the FileSystem finds no config, no modes and no profiles.
 */
const VIRTUAL_ROOT = '/po-virtual';
const HOME = `${VIRTUAL_ROOT}/home`;
const REPO = `${VIRTUAL_ROOT}/repo`;
const THINKING = 'modes.planning.main.thinking';
const MODES = `defaultPreset: copilot
preset:
  copilot:
    description: Coding.
    layers: []
  minimal:
    description: Bare.
    layers: []
`;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

let realRoot: string;
let handlers: PoApiHandler[];
const changed = vi.fn();

/** The Node filesystem with `VIRTUAL_ROOT` rebased onto `real`, so the path exists only through this object. */
function rebased(base: FileSystem, real: string): FileSystem {
  const toReal = (value: string) =>
    value === VIRTUAL_ROOT || value.startsWith(`${VIRTUAL_ROOT}/`) ? real + value.slice(VIRTUAL_ROOT.length) : value;
  const toVirtual = (value: string) =>
    value === real || value.startsWith(`${real}/`) ? VIRTUAL_ROOT + value.slice(real.length) : value;
  const mapIn = (value: unknown): unknown =>
    typeof value === 'string' ? toReal(value) : Array.isArray(value) ? value.map(mapIn) : value;
  const mapOut = (value: unknown): unknown => {
    if (typeof value === 'string') return toVirtual(value);
    if (Array.isArray(value)) return value.map(mapOut);
    if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, key === 'path' ? mapOut(entry) : entry]),
      );
    }
    return value;
  };
  return new Proxy(base, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== 'function') return property === 'cwd' ? toVirtual(String(member)) : member;
      const pathArguments = property === 'renameFile' ? 2 : 1;
      return async (...args: unknown[]) => {
        const mapped = args.map((arg, index) => (index < pathArguments ? mapIn(arg) : arg));
        const result: unknown = await (member as (...values: unknown[]) => Promise<unknown>).apply(target, mapped);
        if (typeof result === 'object' && result !== null && 'ok' in result && 'value' in result) {
          return { ...result, value: mapOut(result.value) };
        }
        return result;
      };
    },
  });
}

function write(virtualPath: string, text: string): void {
  const file = realRoot + virtualPath.slice(VIRTUAL_ROOT.length);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const read = (virtualPath: string) => fs.readFileSync(realRoot + virtualPath.slice(VIRTUAL_ROOT.length), 'utf8');
const GLOBAL_CONFIG = `modes:\n  planning:\n    main:\n      thinking: high\n`;
const REPOSITORY_CONFIG = `# keep\nmodes:\n  planning:\n    main:\n      thinking: low\n`;

beforeEach(() => {
  expect(fs.existsSync(VIRTUAL_ROOT)).toBe(false);
  realRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-settings-fs-')));
  write(`${HOME}/.po/config.yaml`, GLOBAL_CONFIG);
  write(`${HOME}/.po/presets.yaml`, MODES);
  write(`${HOME}/.po/domains.yaml`, 'domains:\n  qa:\n    plugins: []\n');
  write(`${REPO}/.po/config.yaml`, REPOSITORY_CONFIG);
  write(`${REPO}/agents/ada/SOUL.md`, 'Never invent metrics.');
  write(`${REPO}/.po/profiles.yaml`, 'profiles:\n  entries:\n    writer:\n      persona: agents/ada\n');
  handlers = [];
  changed.mockClear();
});

afterEach(() => {
  for (const handler of handlers) handler.close();
  fs.rmSync(realRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function mount(scope: 'host' | 'workspace', environment: Record<string, string> = {}) {
  const context: PoApiContext = {
    scope,
    homeDirectory: HOME,
    environment,
    onNotice: () => {},
    configurationChanged: changed,
    ...(scope === 'workspace' ? { workspaceId: 'repo', workspaceRoot: REPO, cwd: REPO } : {}),
    repositories: () => [{ id: 'repo', name: 'repo', path: REPO, active: false }],
  };
  const handler = createSettingsApi(rebased(createNodePlatform().env(realRoot), realRoot), undefined, path).start(
    context,
  );
  handlers.push(handler);
  return {
    request: (route: string, body?: unknown) =>
      handler.fetch(
        new Request(
          `http://mount${route}`,
          body === undefined
            ? undefined
            : { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        ),
      ),
  };
}

describe('settings mounts over an injected FileSystem', () => {
  it('reads global and repository values with their file hashes through the FileSystem only', async () => {
    // An ambient PO_HOME that would break the read if the mount fell back to the host environment.
    const ambient = path.join(realRoot, 'ambient');
    fs.mkdirSync(ambient);
    fs.writeFileSync(path.join(ambient, 'config.yaml'), 'not: [valid\n');
    vi.stubEnv('PO_HOME', ambient);
    const global = (await (await mount('host').request(`/?key=${THINKING}`)).json()) as SettingsWireConfigView;
    expect(global).toMatchObject({
      repoRoot: '',
      values: { [THINKING]: { value: 'high', origin: 'host' } },
      hashes: { host: sha256(GLOBAL_CONFIG) },
    });
    const workspace = (await (await mount('workspace').request(`/?key=${THINKING}`)).json()) as SettingsWireConfigView;
    expect(workspace).toMatchObject({
      repoRoot: REPO,
      values: { [THINKING]: { value: 'low', origin: 'repository' } },
      hashes: { host: sha256(GLOBAL_CONFIG), repository: sha256(REPOSITORY_CONFIG) },
    });
  });

  it('builds the repository view and its catalogs from files behind the FileSystem', async () => {
    const response = await mount('workspace').request('/repository');
    expect(response.status).toBe(200);
    const view = (await response.json()) as RepositorySettingsView;
    expect(view.hash).toBe(sha256(REPOSITORY_CONFIG));
    expect(view.catalogs.presets.map((mode) => mode.name)).toEqual(['copilot', 'minimal']);
    expect(view.catalogs.domains.map((domain) => domain.name)).toContain('qa');
    expect(view.catalogs.profiles).toEqual([{ name: 'writer' }]);
    expect(view.selection.preset.effective).toBe('copilot');
  });

  it('reads presets, domains and profiles from the session PO_HOME, not the host default', async () => {
    const poHome = `${VIRTUAL_ROOT}/session-po`;
    write(
      `${poHome}/presets.yaml`,
      'defaultPreset: scoped\npreset:\n  scoped:\n    description: Scoped.\n    layers: []\n',
    );
    write(`${poHome}/domains.yaml`, 'domains:\n  scoped-domain:\n    plugins: []\n');
    write(`${poHome}/agents/sol/SOUL.md`, 'Be brief.');
    write(`${poHome}/profiles.yaml`, 'profiles:\n  entries:\n    scoped-profile:\n      persona: agents/sol\n');
    const view = (await (
      await mount('workspace', { PO_HOME: poHome }).request('/repository')
    ).json()) as RepositorySettingsView;
    expect(view.catalogs.presets.map((mode) => mode.name)).toContain('scoped');
    expect(view.catalogs.domains.map((domain) => domain.name)).toContain('scoped-domain');
    expect(view.catalogs.profiles).toContainEqual({ name: 'scoped-profile' });
  });
  it('validates a selection against those catalogs and persists it through the FileSystem', async () => {
    const workspace = mount('workspace');
    const before = (await (await workspace.request('/repository')).json()) as RepositorySettingsView;
    const request = { repositoryId: 'repo', expectedHash: before.hash };
    expect(
      (await workspace.request('/repository/selection', { ...request, expectedHash: 'old', changes: { domains: [] } }))
        .status,
    ).toBe(409);
    expect(
      (await workspace.request('/repository/selection', { ...request, changes: { profile: 'missing' } })).status,
    ).toBe(422);
    expect(read(`${REPO}/.po/config.yaml`)).toBe(REPOSITORY_CONFIG);
    const saved = await workspace.request('/repository/selection', {
      ...request,
      changes: { preset: 'minimal', domains: ['qa'], profile: 'writer' },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const text = read(`${REPO}/.po/config.yaml`);
    expect(text).toContain('# keep');
    expect(text).toContain('preset: minimal');
    expect(await saved.json()).toMatchObject({
      hash: sha256(text),
      selection: {
        preset: { effective: 'minimal', origin: 'repository' },
        domains: { effective: ['qa'], origin: 'repository' },
        profile: { effective: 'writer', origin: 'repository' },
      },
    });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('checks the read hash before a value write and answers with the rewritten file hash', async () => {
    const global = mount('host');
    const body = {
      scope: 'host',
      repoRoot: '',
      keyPath: ['modes', 'planning', 'main', 'thinking'],
      value: 'medium',
      expectedHash: sha256(GLOBAL_CONFIG),
    };
    const stale = await global.request('/value', { ...body, expectedHash: 'old' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ hash: sha256(GLOBAL_CONFIG) });
    expect(read(`${HOME}/.po/config.yaml`)).toBe(GLOBAL_CONFIG);
    const saved = await global.request('/value', body);
    expect(saved.status, await saved.clone().text()).toBe(200);
    const text = read(`${HOME}/.po/config.yaml`);
    expect(text).toContain('thinking: medium');
    expect(await saved.json()).toMatchObject({
      values: { [THINKING]: { value: 'medium', origin: 'host' } },
      hashes: { host: sha256(text) },
    });
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
