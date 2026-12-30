import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse, parseDocument } from 'yaml';

import { readPoConfigLayers } from '../src/services/config';
import {
  globalPoConfigDirectory,
  globalPoConfigPath,
  globalSettingsCachePath,
  repositoryConfigFor,
} from '../src/services/config/core';
import { readPresetsConfig } from '../src/services/presetConfig';
import { withSettingsWrite, writePreset } from '../src/services/presets';
import { pathFor } from '../src/services/settings';
import { createSettingsApi } from '../src/services/settingsApi';
import { settingsConfigViewToWire, settingsScopeFromWire, settingsScopeToWire } from '../src/services/settingsWire';
import type { PresetLayerRequest } from '../src/types/settings';
import type { SettingsWireConfigView } from '../src/types/settings';

let directory: string;
let home: string;
let repo: string;
let handlers: PoApiHandler[];
const changed = vi.fn();
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-settings-mount-'));
  home = path.join(directory, 'home');
  repo = path.join(directory, 'repo');
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
  fs.writeFileSync(path.join(home, '.po', 'config.yaml'), 'modes:\n  planning:\n    main:\n      thinking: high\n');
  fs.writeFileSync(
    path.join(repo, '.po', 'config.yaml'),
    '# keep\nmodes:\n  planning:\n    main:\n      thinking: low\n',
  );
  handlers = [];
  changed.mockClear();
});
afterEach(() => {
  for (const handler of handlers) handler.close();
  fs.rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
function mount(scope: 'host' | 'workspace', environment: PoApiContext['environment'] = {}) {
  const context: PoApiContext = {
    scope,
    homeDirectory: home,
    environment,
    onNotice: () => {},
    configurationChanged: changed,
    ...(scope === 'workspace' ? { workspaceId: 'repo', workspaceRoot: repo, cwd: repo } : {}),
    repositories: () => [{ id: 'repo', name: 'repo', path: repo, active: false }],
  };
  const handler = createSettingsApi(createNodePlatform().env(directory), undefined, path).start(context);
  handlers.push(handler);
  return {
    handler,
    internalAdd: (body: PresetLayerRequest) =>
      withSettingsWrite(async () => {
        const result = await writePreset(
          createNodePlatform().env(directory),
          home,
          {},
          'add-layer',
          body,
          scope === 'workspace' ? repo : undefined,
          context.repositories?.(),
          path,
        );
        return 'error' in result
          ? Response.json(
              { ...result, ...(result.conflict ? { hash: result.conflict.hash } : {}) },
              { status: result.conflict ? 409 : 422 },
            )
          : Response.json(result);
      }),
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

describe('configuration mount ownership', () => {
  it('uses only the injected home and admitted PO_HOME for global reads, hashes and writes', async () => {
    const environment = { PO_HOME: '.po/test' };
    const admittedDirectory = path.join(home, '.po', 'test');
    const admittedFile = path.join(admittedDirectory, 'config.yaml');
    const defaultFile = path.join(home, '.po', 'config.yaml');
    const defaultText = fs.readFileSync(defaultFile, 'utf8');
    const ambientDirectory = path.join(directory, 'ambient');
    fs.mkdirSync(admittedDirectory, { recursive: true });
    fs.mkdirSync(ambientDirectory);
    const admittedText = '# admitted\nmodes:\n  planning:\n    main:\n      thinking: medium\n';
    fs.writeFileSync(admittedFile, admittedText);
    fs.writeFileSync(path.join(ambientDirectory, 'config.yaml'), 'not: [valid\n');
    vi.stubEnv('PO_HOME', ambientDirectory);
    // The mount below must not read ambient host environment.
    expect(globalPoConfigDirectory(home, undefined, path)).toBe(path.join(home, '.po'));
    expect(globalPoConfigPath(home, undefined, path)).toBe(path.join(home, '.po', 'config.yaml'));
    expect(globalPoConfigDirectory(home, { PO_HOME: ambientDirectory }, path)).toBe(ambientDirectory);
    expect(globalPoConfigPath(home, { PO_HOME: ambientDirectory }, path)).toBe(
      path.join(ambientDirectory, 'config.yaml'),
    );
    expect(globalPoConfigPath(home, {}, path)).toBe(defaultFile);
    expect(await (await mount('host').request('/?key=modes.planning.main.thinking')).json()).toMatchObject({
      values: { 'modes.planning.main.thinking': { value: 'high', origin: 'host' } },
    });
    const global = mount('host', environment);
    const before = (await (
      await global.request('/?key=modes.planning.main.thinking')
    ).json()) as SettingsWireConfigView;
    expect(before).toMatchObject({
      values: { 'modes.planning.main.thinking': { value: 'medium', origin: 'host' } },
      hashes: { host: createHash('sha256').update(admittedText).digest('hex') },
    });
    const body = {
      scope: 'host',
      repoRoot: '',
      keyPath: ['modes', 'planning', 'main', 'thinking'],
      value: 'low',
      expectedHash: before.hashes.host,
    };
    expect((await global.request('/value', { ...body, expectedHash: 'stale' })).status).toBe(409);
    expect((await global.request('/value', { ...body, value: 'invalid-thinking' })).status).toBe(422);
    expect(fs.readFileSync(admittedFile, 'utf8')).toBe(admittedText);
    const response = await global.request('/value', body);
    expect(response.status).toBe(200);
    const saved = fs.readFileSync(admittedFile, 'utf8');
    expect(saved).toContain('# admitted');
    expect(saved).toContain('thinking: low');
    const after = (await response.json()) as SettingsWireConfigView;
    expect(after).toMatchObject({
      values: { 'modes.planning.main.thinking': { value: 'low', origin: 'host' } },
      hashes: { host: createHash('sha256').update(saved).digest('hex') },
    });
    expect(await (await global.request('/?key=modes.planning.main.thinking')).json()).toEqual(after);
    expect((await global.request('/value', body)).status).toBe(409);
    expect(fs.readFileSync(defaultFile, 'utf8')).toBe(defaultText);
    expect(fs.readFileSync(path.join(ambientDirectory, 'config.yaml'), 'utf8')).toBe('not: [valid\n');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('resolves shared layer paths with explicit environment and suppresses a duplicate global layer', async () => {
    const environment = { PO_HOME: '~/.po/test' };
    const expectedDirectory = path.join(home, '.po', 'test');
    expect(globalPoConfigDirectory(home, environment, path)).toBe(expectedDirectory);
    expect(globalPoConfigPath(home, environment, path)).toBe(path.join(expectedDirectory, 'config.yaml'));
    expect(pathFor(path, 'host', '', home, environment)).toBe(path.join(expectedDirectory, 'config.yaml'));
    expect(pathFor(path, 'repository', repo, home, environment)).toBe(path.join(repo, '.po', 'config.yaml'));
    const globalRoot = path.join(directory, 'custom-root');
    const absoluteEnvironment = { PO_HOME: path.join(globalRoot, '.po') };
    fs.mkdirSync(absoluteEnvironment.PO_HOME, { recursive: true });
    fs.writeFileSync(path.join(absoluteEnvironment.PO_HOME, 'config.yaml'), 'editor:\n  command: admitted\n');
    expect(repositoryConfigFor(path, globalRoot, home, absoluteEnvironment)).toBeUndefined();
    const layers = await readPoConfigLayers(createNodePlatform().env(directory), globalRoot, BACKGROUND_CONTEXT, {
      path,
      homeDirectory: home,
      environment: absoluteEnvironment,
    });
    expect(layers.globalFile.filePath).toBe(path.join(absoluteEnvironment.PO_HOME, 'config.yaml'));
    expect(layers.repositoryFile.filePath).toBe('');
    expect(layers.effective.editor?.command).toBe('admitted');
  });

  it('reads home independently and overlays repository values only inside its workspace', async () => {
    const global = mount('host');
    const workspace = mount('workspace');
    const route = '/?key=modes.planning.main.thinking';
    expect(await (await global.request(route)).json()).toMatchObject({
      repoRoot: '',
      values: { 'modes.planning.main.thinking': { value: 'high', origin: 'host' } },
    });
    expect(await (await workspace.request(route)).json()).toMatchObject({
      repoRoot: repo,
      values: { 'modes.planning.main.thinking': { value: 'low', origin: 'repository' } },
    });
    expect(await (await global.request('/repositories')).json()).toMatchObject({
      repositories: [{ id: 'repo', active: false }],
    });
    expect((await global.request('/repository')).status).toBe(404);
    expect((await workspace.request('/missing')).status).toBe(404);
  });

  it('rejects cross-mount writes and serializes competing writes against their read hash', async () => {
    const workspace = mount('workspace');
    const before = (await (await workspace.request('/')).json()) as SettingsWireConfigView;
    const body = {
      scope: 'repository',
      repoRoot: repo,
      keyPath: ['modes', 'planning', 'main', 'thinking'],
      value: 'medium',
      expectedHash: before.hashes.repository,
    };
    expect((await workspace.request('/value', { ...body, repoRoot: path.join(directory, 'another') })).status).toBe(
      403,
    );
    expect((await workspace.request('/value', { ...body, scope: 'host' })).status).toBe(403);
    const results = await Promise.all([
      workspace.request('/value', body),
      workspace.request('/value', { ...body, value: 'high' }),
    ]);
    expect(results.map((response) => response.status)).toEqual([200, 409]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(repo, '.po', 'config.yaml'), 'utf8')).toContain('# keep');
    const next = (await results[0].json()) as SettingsWireConfigView;
    expect(
      (await workspace.request('/value', { ...body, value: null, expectedHash: next.hashes.repository })).status,
    ).toBe(200);
    expect(await (await workspace.request('/?key=modes.planning.main.thinking')).json()).toMatchObject({
      values: { 'modes.planning.main.thinking': { value: 'high', origin: 'host' } },
    });
  });

  it('owns machine images globally and reports invalid requests without writing', async () => {
    const global = mount('host');
    const workspace = mount('workspace');
    expect((await workspace.request('/images')).status).toBe(404);
    expect((await global.request('/images')).status).toBe(200);
    expect(await (await global.request('/images', { autoResize: false, maxDimension: 1200 })).json()).toMatchObject({
      autoResize: false,
      maxDimension: 1200,
    });
    expect((await global.request('/images', { autoResize: 'false' })).status).toBe(400);
    expect((await global.request('/value', {})).status).toBe(400);
    expect((await global.request('/repository/selection', {})).status).toBe(400);
    expect((await global.handler.fetch(new Request('http://mount/value', { method: 'PUT', body: '{' }))).status).toBe(
      400,
    );
    global.handler.close();
    expect((await global.request('/')).status).toBe(503);
  });
  it('lists global presets and sets the default, keeping comments and refusing unknown names', async () => {
    const modesFile = path.join(home, '.po', 'presets.yaml');
    fs.writeFileSync(
      modesFile,
      `# my presets
default:
  packages: [po-help]
layers:
  coding:
    packages: [po-git, { name: po-lint }]
defaultPreset: copilot
preset:
  copilot:
    description: Coding.
    layers: [coding]
  minimal:
    description: Bare.
    layers: []
`,
    );
    const global = mount('host');
    expect((await mount('workspace').request('/presets')).status).toBe(200);
    const read = (await (await global.request('/presets')).json()) as { hash: string };
    expect(read).toEqual({
      defaultPreset: 'copilot',
      alwaysIncluded: ['po-help'],
      presets: [
        { name: 'copilot', description: 'Coding.', layers: [{ name: 'coding', packages: ['po-git', 'po-lint'] }] },
        { name: 'minimal', description: 'Bare.', layers: [] },
      ],
      hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      defaultHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    const expectedHash = read.hash;
    expect((await global.request('/presets', { defaultPreset: 'missing', expectedHash })).status).toBe(422);
    expect((await global.request('/presets', {})).status).toBe(400);
    // A write that cannot prove which file it read is refused before anything is touched.
    expect((await global.request('/presets', { defaultPreset: 'minimal' })).status).toBe(400);
    expect(changed).not.toHaveBeenCalled();

    // A hand edit after the page read the file makes the write a conflict, not a silent overwrite.
    fs.appendFileSync(modesFile, '# edited by hand\n');
    const stale = await global.request('/presets', { defaultPreset: 'minimal', expectedHash });
    expect(stale.status).toBe(409);
    const current = ((await stale.json()) as { hash: string }).hash;
    expect(current).not.toBe(expectedHash);
    expect(fs.readFileSync(modesFile, 'utf8')).toMatch(/defaultPreset: copilot\n/u);
    expect(changed).not.toHaveBeenCalled();

    const saved = await global.request('/presets', { defaultPreset: 'minimal', expectedHash: current });
    expect(await saved.json()).toMatchObject({ defaultPreset: 'minimal' });
    expect(fs.readFileSync(modesFile, 'utf8')).toMatch(
      /^# my presets\n[\s\S]*defaultPreset: minimal\n[\s\S]*# edited by hand\n/u,
    );
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it('validates atomic workspace selection writes before persisting any axis', async () => {
    const workspace = mount('workspace');
    const before = (await (await workspace.request('/repository')).json()) as { hash: string };
    const request = { repositoryId: 'repo', expectedHash: before.hash, changes: { domains: [] } };
    expect((await workspace.request('/repository/selection', { ...request, repositoryId: 'another' })).status).toBe(
      404,
    );
    expect((await workspace.request('/repository/selection', { ...request, expectedHash: 'old' })).status).toBe(409);
    for (const changes of [{ preset: 'missing' }, { domains: ['missing'] }, { profile: 'missing' }]) {
      expect((await workspace.request('/repository/selection', { ...request, changes })).status).toBe(422);
    }
    for (const changes of [{}, { extra: true }, { preset: '' }, { domains: [2] }, { profile: false }]) {
      expect((await workspace.request('/repository/selection', { ...request, changes })).status).toBe(400);
    }
    expect(changed).not.toHaveBeenCalled();
    const saved = await workspace.request('/repository/selection', request);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ selection: { domains: { effective: [], origin: 'repository' } } });
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

it('atomically configures Voice with numeric values and preserves scope restrictions', async () => {
  const global = mount('host');
  const before = (await (await global.request('/')).json()) as SettingsWireConfigView;
  const keyPath = ['voice', 'autoCapture', 'utteranceIdleMs'];
  const edits = [
    { keyPath: ['voice', 'autoCapture', 'model'], value: 'provider/model' },
    { keyPath: ['voice', 'autoCapture', 'tts', 'engine'], value: 'macos-say' },
    { keyPath, value: 3500 },
  ];
  const request = { repoRoot: '', scope: 'host', edits, expectedHash: before.hashes.host };
  const response = await global.request('/value', request);
  expect(response.status).toBe(200);
  const file = path.join(home, '.po', 'config.yaml');
  const saved = fs.readFileSync(file, 'utf8');
  expect(saved).toContain('utteranceIdleMs: 3500');
  const view = (await response.json()) as SettingsWireConfigView;
  expect(
    (
      await global.request('/value', {
        ...request,
        edits: [
          { keyPath: ['voice', 'language'], value: 'fr' },
          { keyPath, value: -1 },
        ],
        expectedHash: view.hashes.host,
      })
    ).status,
  ).toBe(422);
  expect(fs.readFileSync(file, 'utf8')).toBe(saved);
  const workspace = mount('workspace');
  const workspaceBefore = (await (await workspace.request('/')).json()) as SettingsWireConfigView;
  expect(
    (
      await workspace.request('/value', {
        ...request,
        repoRoot: repo,
        scope: 'repository',
        expectedHash: workspaceBefore.hashes.repository,
      })
    ).status,
  ).toBe(409);
});

describe('host settings wire vocabulary', () => {
  it('uses host values and refuses the old scope', async () => {
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), 'editor:\n  command: vim\n');
    const host = mount('host');
    const before = (await (await host.request('/?key=editor.command')).json()) as SettingsWireConfigView;
    expect(before.values['editor.command']).toEqual({ value: 'vim', origin: 'host', scope: 'host' });
    expect(Object.keys(before.hashes).sort()).toEqual(['host', 'repository']);
    const body = {
      scope: 'global',
      repoRoot: '',
      keyPath: ['editor', 'command'],
      value: 'nvim',
      expectedHash: before.hashes.host,
    };
    const refused = await host.request('/value', body);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "The 'global' scope was renamed to 'host'. Update this client." });
    expect((await host.request('/value', { ...body, scope: 'host' })).status).toBe(200);
    expect(settingsScopeToWire('host')).toBe('host');
    expect(settingsScopeFromWire('global')).toBeUndefined();
  });

  it('reports a Global-only value as default with fromGlobal, never as a global origin', async () => {
    const member = { issuer: 'https://issuer.test', org: 'org', subject: 'owner' };
    const trustPath = path.join(home, '.po', 'web', 'hub-trust.json');
    fs.mkdirSync(path.dirname(trustPath), { recursive: true });
    fs.writeFileSync(
      trustPath,
      JSON.stringify({
        owner: { issuer: member.issuer, subject: member.subject },
        ownerNetworkId: member.org,
        issuers: [{ issuer: member.issuer }],
      }),
    );
    const yaml = 'voice:\n  language: fr\nmodes:\n  planning:\n    main:\n      thinking: minimal\n';
    fs.writeFileSync(globalSettingsCachePath(home, {}, path), JSON.stringify({ binding: member, yaml }));
    const view = (await (
      await mount('host').request('/?key=voice.language&key=modes.planning.main.thinking')
    ).json()) as SettingsWireConfigView;
    expect(view.values['voice.language']).toMatchObject({ value: 'fr', origin: 'default', fromGlobal: true });
    // The host file sets this key, so it wins over Global and carries no Global provenance.
    expect(view.values['modes.planning.main.thinking']).toEqual({ value: 'high', origin: 'host', scope: 'both' });
    expect(Object.values(view.values).map((value) => value.origin)).not.toContain('global');
    expect(
      settingsConfigViewToWire({
        repoRoot: '',
        values: { a: { origin: 'default', scope: 'host' } },
        hashes: { host: '', repository: '' },
      }).values.a,
    ).not.toHaveProperty('fromGlobal');
  });
});

const handWrittenModes = `# personal presets
layers:
  shared: # keep layer comment
    packages:
      - name: po-git
        optional: true
        config: { z: 3, a: false } # package options
      - po-help
  hidden: null # keep null override
preset:
  everyday:
    description: Everyday.
    layers: [shared]
  spare: # spare comment
    description: Spare.
    layers: []
  hidden: null
defaultPreset: everyday
`;

function presetFiles() {
  const host = path.join(home, '.po', 'presets.yaml');
  const workspace = path.join(repo, '.po', 'presets.yaml');
  fs.writeFileSync(host, handWrittenModes);
  return { host, workspace };
}

describe('preset edits', () => {
  it('round-trips handwritten YAML after all six operations without editing shared layers', async () => {
    const { host } = presetFiles();
    const api = mount('host');
    const original = parse(handWrittenModes);
    // Po's own loader, not only a YAML parser: the file must still load, and load the same.
    const load = () =>
      readPresetsConfig(createNodePlatform().env(directory), repo, BACKGROUND_CONTEXT, {
        path,
        homeDirectory: home,
        environment: {},
      });
    const loaded = await load();
    // A write saves through the YAML library, which settles formatting once (`[shared]` becomes
    // `[ shared ]`, a comment after a key moves under it). Beyond that settled form, nothing may change.
    const settled = parseDocument(handWrittenModes).toString();
    // The only lines these operations are allowed to rewrite.
    const rewritten = ['    layers: []', 'defaultPreset: everyday'];
    const untouched = settled.split('\n').filter((line) => !rewritten.includes(line));
    const operations = [
      ['create', { name: 'new', description: 'New.', layers: ['shared'] }],
      ['rename', { name: 'new', newName: 'renamed' }],
      ['add-layer', { name: 'spare', layer: 'shared' }],
      ['remove-layer', { name: 'spare', layer: 'shared' }],
      ['', { defaultPreset: 'spare' }],
      ['delete', { name: 'renamed' }],
      // Back to the handwritten default, so the file can be compared with what the person wrote.
      ['', { defaultPreset: 'everyday' }],
    ] as const;
    for (const [operation, body] of operations) {
      const before = (await (await api.request('/presets')).json()) as { hash: string };
      const response = await api.request(`/presets${operation ? `/${operation}` : ''}`, {
        scope: 'host',
        expectedHash: before.hash,
        ...body,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ writtenFile: host });
      const text = fs.readFileSync(host, 'utf8');
      expect(text).toContain('# personal presets');
      expect(text).toContain('# keep layer comment');
      expect(text).toContain('# package options');
      expect(text).toContain('# spare comment');
      const saved = parse(text);
      expect(saved.layers).toEqual(original.layers);
      expect(Object.keys(saved.layers)).toEqual(['shared', 'hidden']);
      expect(saved.preset.hidden).toBeNull();
      expect(saved.preset.everyday).toEqual(original.preset.everyday);
      expect(Object.keys(saved)).toEqual(Object.keys(original));
      // Every line no operation targets is still there byte for byte, in its place.
      let kept = 0;
      for (const line of text.split('\n')) if (line === untouched[kept]) kept += 1;
      expect(untouched.slice(kept), text).toEqual([]);
      const reloaded = await load();
      expect(reloaded.layers).toEqual(loaded.layers);
      expect(reloaded.preset.everyday).toEqual(loaded.preset.everyday);
    }
    // Every change undone: only the library's settled formatting separates this from the handwritten file.
    expect(fs.readFileSync(host, 'utf8')).toBe(settled);
    expect(await load()).toEqual(loaded);
  });

  it('renames a handwritten key in place, preserving comments and preset order', async () => {
    const { host } = presetFiles();
    const api = mount('host');
    const before = (await (await api.request('/presets')).json()) as { hash: string };
    expect(
      (
        await api.request('/presets/rename', {
          scope: 'host',
          expectedHash: before.hash,
          name: 'spare',
          newName: 'renamed',
        })
      ).status,
    ).toBe(200);
    const text = fs.readFileSync(host, 'utf8');
    expect(text).toMatch(/renamed:\s+# spare comment/u);
    expect(Object.keys(parse(text).preset)).toEqual(['everyday', 'renamed', 'hidden']);
    expect(parse(text).layers).toEqual(parse(handWrittenModes).layers);
  });

  it.each(['host', 'workspace'] as const)('refuses public layer definitions on %s without writing', async (scope) => {
    const { host, workspace } = presetFiles();
    const api = mount(scope);
    const before = fs.readFileSync(host, 'utf8');
    const view = (await (await api.request('/presets')).json()) as { defaultHash: string };
    for (const definition of [{ packages: ['uncurated-package'] }, null, {}]) {
      expect(
        (
          await api.request('/presets/add-layer', {
            scope: scope === 'host' ? 'host' : 'workspace:repo',
            name: '',
            layer: 'evil',
            expectedHash: view.defaultHash,
            definition,
          })
        ).status,
      ).toBe(400);
    }
    expect(fs.readFileSync(host, 'utf8')).toBe(before);
    expect(fs.existsSync(workspace)).toBe(false);
  });

  it('inserts a missing definition once, refuses conflicts and never changes a shared package list', async () => {
    const { host } = presetFiles();
    const api = mount('host');
    const before = (await (await api.request('/presets')).json()) as { hash: string };
    const request: PresetLayerRequest = {
      scope: 'host',
      name: 'spare',
      layer: 'new',
      expectedHash: before.hash,
      definition: { packages: [{ name: 'po-new', config: { enabled: false } }] },
    };
    expect((await api.internalAdd(request)).status).toBe(200);
    const saved = fs.readFileSync(host, 'utf8');
    const next = (await (await api.request('/presets')).json()) as { hash: string };
    expect(
      (
        await api.internalAdd({
          ...request,
          expectedHash: next.hash,
          name: 'everyday',
          definition: { packages: ['different'] },
        })
      ).status,
    ).toBe(422);
    expect(fs.readFileSync(host, 'utf8')).toBe(saved);
    expect((await api.internalAdd({ ...request, expectedHash: next.hash, name: 'everyday' })).status).toBe(200);
    expect(parse(fs.readFileSync(host, 'utf8')).layers.new).toEqual(request.definition);
    expect(parse(fs.readFileSync(host, 'utf8')).preset.everyday.layers).toEqual(['shared', 'new']);
    // The same packages written as mappings (to carry options, as the shipped team layer is) are no conflict.
    const last = (await (await api.request('/presets')).json()) as { hash: string };
    const sameShared = { packages: ['po-git', 'po-help'] };
    expect(
      (await api.internalAdd({ ...request, expectedHash: last.hash, layer: 'shared', definition: sameShared })).status,
    ).toBe(200);
    expect(parse(fs.readFileSync(host, 'utf8')).layers.shared).toEqual(parse(handWrittenModes).layers.shared);
    expect(parse(fs.readFileSync(host, 'utf8')).preset.spare.layers).toEqual(['new', 'shared']);
  });

  it('writes repository overrides locally and reports the host file for an inherited default add', async () => {
    const { host, workspace } = presetFiles();
    const api = mount('workspace');
    let before = (await (await api.request('/presets')).json()) as {
      hash: string;
      hostHash: string;
      defaultHash: string;
      presets: { inherited?: boolean }[];
    };
    // The view names the token a default add checks, so the page needs no retry to find it.
    expect(before.defaultHash).toBe(before.hostHash);
    expect(before.presets.every((preset) => preset.inherited === true)).toBe(true);
    const request = { scope: 'workspace:repo' as const, name: '', layer: 'new', definition: { packages: ['po-new'] } };
    expect((await api.internalAdd({ ...request, expectedHash: before.hash })).status).toBe(409);
    const response = await api.internalAdd({ ...request, expectedHash: before.hostHash });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ writtenFile: host });
    expect(fs.existsSync(workspace)).toBe(false);
    const hostSaved = fs.readFileSync(host, 'utf8');
    before = (await (await api.request('/presets')).json()) as typeof before;
    const created = await api.request('/presets/create', {
      scope: 'workspace:repo',
      expectedHash: before.hash,
      name: 'everyday',
      description: 'Local.',
      layers: ['shared'],
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({
      writtenFile: workspace,
      presets: expect.arrayContaining([expect.objectContaining({ name: 'everyday', overridesHost: true })]),
    });
    // A file Po creates reads like one a person would write: block style, not one `{ ... }` line.
    expect(fs.readFileSync(workspace, 'utf8')).toMatch(/^preset:\n  everyday:\n    description: Local\.\n/u);
    before = (await (await api.request('/presets')).json()) as typeof before;
    expect(
      (
        await api.request('/presets/remove-layer', {
          scope: 'workspace:repo',
          expectedHash: before.hash,
          name: 'everyday',
          layer: 'shared',
        })
      ).status,
    ).toBe(200);
    expect(fs.readFileSync(host, 'utf8')).toBe(hostSaved);
    expect(parse(fs.readFileSync(workspace, 'utf8')).preset.everyday.layers).toEqual([]);
    // Adding to a host preset by name gives the workspace its own copy, beside the presets it already has.
    before = (await (await api.request('/presets')).json()) as typeof before;
    const hostSpare = parse(hostSaved).preset.spare.layers as string[];
    const copied = await api.internalAdd({ ...request, name: 'spare', expectedHash: before.hash });
    expect(copied.status, await copied.clone().text()).toBe(200);
    expect(fs.readFileSync(host, 'utf8')).toBe(hostSaved);
    expect(parse(fs.readFileSync(workspace, 'utf8')).preset.spare.layers).toEqual([...hostSpare, 'new']);
    expect(
      (await api.request('/presets/delete', { scope: 'workspace:other', expectedHash: '', name: 'everyday' })).status,
    ).toBe(403);
  });

  it.each(['add-layer', 'remove-layer'])('guards named workspace %s with both revisions', async (operation) => {
    const { host, workspace } = presetFiles();
    const sibling = path.join(directory, 'sibling', '.po', 'presets.yaml');
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.writeFileSync(sibling, handWrittenModes);
    const local = '# keep local\nlayers:\n  extra: { packages: [po-extra] }\n';
    fs.writeFileSync(workspace, local);
    const api = mount('workspace');
    const before = (await (await api.request('/presets')).json()) as {
      hash: string;
      hostHash: string;
      defaultPreset: string;
    };
    expect(before).toMatchObject({ supportsExpectedHostHash: true });
    const request = {
      scope: 'workspace:repo' as const,
      name: before.defaultPreset,
      layer: operation === 'add-layer' ? 'extra' : 'shared',
      expectedHash: before.hash,
      expectedHostHash: before.hostHash,
    };
    const route = '/presets/' + operation;
    for (const field of ['expectedHash', 'expectedHostHash']) {
      const stale = await api.request(route, { ...request, [field]: 'stale' });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ error: 'Your presets changed since this page loaded.', hash: before.hash });
      expect(fs.readFileSync(workspace, 'utf8')).toBe(local);
    }
    expect((await api.request(route, { ...request, expectedHostHash: null })).status).toBe(400);
    expect((await api.request(route, { ...request, name: '', expectedHash: before.hostHash })).status).toBe(400);
    if (operation === 'add-layer') {
      expect((await api.internalAdd({ ...request, expectedHostHash: 'stale' })).status).toBe(409);
      expect((await api.internalAdd({ ...request, name: '', expectedHash: before.hostHash })).status).toBe(422);
    }
    const saved = await api.request(route, request);
    expect(saved.status, await saved.clone().text()).toBe(200);
    const text = fs.readFileSync(workspace, 'utf8');
    expect(text).toContain('# keep local');
    expect(parse(text).preset.everyday).toEqual({
      description: 'Everyday.',
      layers: operation === 'add-layer' ? ['shared', 'extra'] : [],
    });
    expect((await api.request(route, request)).status).toBe(409);
    expect(fs.readFileSync(host, 'utf8')).toBe(handWrittenModes);
    expect(fs.readFileSync(sibling, 'utf8')).toBe(handWrittenModes);
  });

  it('serializes concurrent host and inherited-default writes, returning the current hash to the loser', async () => {
    presetFiles();
    const host = mount('host');
    const workspace = mount('workspace');
    const before = (await (await host.request('/presets')).json()) as { hash: string };
    const body = { name: 'everyday', layer: 'new', definition: { packages: ['po-new'] }, expectedHash: before.hash };
    const responses = await Promise.all([
      host.internalAdd({ ...body, scope: 'host' }),
      workspace.internalAdd({ ...body, name: '', scope: 'workspace:repo' }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 409]);
    expect(await responses[1].json()).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  });

  it('blocks rename and delete with file and key references, without modifying either file', async () => {
    const { host } = presetFiles();
    fs.writeFileSync(path.join(repo, '.po', 'config.yaml'), 'selection:\n  preset: spare\n');
    const api = mount('host');
    const workspaceApi = mount('workspace');
    const before = (await (await api.request('/presets')).json()) as { hash: string };
    for (const operation of ['rename', 'delete']) {
      const inherited = await workspaceApi.request(`/presets/${operation}`, {
        scope: 'workspace:repo',
        expectedHash: '',
        name: 'everyday',
        newName: 'changed',
      });
      expect(inherited.status).toBe(422);
      expect(await inherited.json()).toMatchObject({ references: [{ file: host, key: 'defaultPreset' }] });
      const response = await api.request(`/presets/${operation}`, {
        scope: 'host',
        expectedHash: before.hash,
        name: 'spare',
        newName: 'changed',
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        references: [{ file: path.join(repo, '.po', 'config.yaml'), key: 'selection.preset' }],
      });
      const defaultResponse = await api.request(`/presets/${operation}`, {
        scope: 'host',
        expectedHash: before.hash,
        name: 'everyday',
        newName: 'changed',
      });
      expect(await defaultResponse.json()).toMatchObject({
        references: expect.arrayContaining([{ file: host, key: 'defaultPreset' }]),
      });
      expect(fs.readFileSync(host, 'utf8')).toBe(handWrittenModes);
    }
  });

  it.each(['create', 'rename', 'delete', '', 'add-layer', 'remove-layer'])(
    'requires a current hash for %s',
    async (operation) => {
      const { host } = presetFiles();
      const api = mount('host');
      const body = {
        scope: 'host',
        expectedHash: 'stale',
        name: 'spare',
        newName: 'renamed',
        description: 'New.',
        defaultPreset: 'spare',
        layer: 'shared',
      };
      const route = `/presets${operation ? `/${operation}` : ''}`;
      expect((await api.request(route, body)).status).toBe(409);
      const { expectedHash: _hash, ...missingHash } = body;
      expect((await api.request(route, missingHash)).status).toBe(400);
      expect(fs.readFileSync(host, 'utf8')).toBe(handWrittenModes);
    },
  );

  it('renames and deletes inherited workspace presets using null overrides, and sets a local default', async () => {
    const { host, workspace } = presetFiles();
    const api = mount('workspace');
    let before = (await (await api.request('/presets')).json()) as { hash: string };
    let response = await api.request('/presets/rename', {
      scope: 'workspace:repo',
      expectedHash: before.hash,
      name: 'spare',
      newName: 'local',
    });
    expect(response.status).toBe(200);
    expect(parse(fs.readFileSync(workspace, 'utf8')).preset.spare).toBeNull();
    before = (await response.json()) as { hash: string };
    response = await api.request('/presets', {
      scope: 'workspace:repo',
      expectedHash: before.hash,
      defaultPreset: 'local',
    });
    expect(response.status).toBe(200);
    expect(parse(fs.readFileSync(workspace, 'utf8')).defaultPreset).toBe('local');
    before = (await response.json()) as { hash: string };
    response = await api.request('/presets/delete', {
      scope: 'workspace:repo',
      expectedHash: before.hash,
      name: 'everyday',
    });
    expect(response.status).toBe(200);
    expect(parse(fs.readFileSync(workspace, 'utf8')).preset.everyday).toBeNull();
    expect(fs.readFileSync(host, 'utf8')).toBe(handWrittenModes);
  });

  it('creates a preset from a name alone, as the Plugins page sends it, and the result still loads', async () => {
    const { host } = presetFiles();
    const api = mount('host');
    const before = (await (await api.request('/presets')).json()) as { hash: string };
    const response = await api.request('/presets/create', {
      scope: 'host',
      expectedHash: before.hash,
      name: 'writing',
      description: '',
      layers: [],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(parse(fs.readFileSync(host, 'utf8')).preset.writing).toEqual({
      description: 'Your own group of plugins.',
      layers: [],
    });
    // A blank description would make Po's loader reject the whole file.
    const loaded = await readPresetsConfig(createNodePlatform().env(directory), repo, BACKGROUND_CONTEXT, {
      path,
      homeDirectory: home,
      environment: {},
    });
    expect(loaded.preset.writing?.layers).toEqual([]);
    expect((await api.request('/presets/create', { ...before, scope: 'host', name: 'x', description: 5 })).status).toBe(
      400,
    );
  });
  it('creates a preset in a comment-only file and ignores ambient PO_HOME', async () => {
    const { workspace } = presetFiles();
    const ambient = path.join(directory, 'ambient');
    fs.mkdirSync(ambient);
    fs.writeFileSync(path.join(ambient, 'presets.yaml'), 'broken: [');
    vi.stubEnv('PO_HOME', ambient);
    fs.writeFileSync(workspace, '# local placeholder\n');
    const api = mount('workspace');
    const before = (await (await api.request('/presets')).json()) as { hash: string };
    expect(
      (
        await api.request('/presets/create', {
          scope: 'workspace:repo',
          expectedHash: before.hash,
          name: 'local',
          description: 'Local.',
          layers: [],
        })
      ).status,
    ).toBe(200);
    expect(fs.readFileSync(workspace, 'utf8')).toContain('# local placeholder');
  });

  it('writes block style again once the last preset was deleted and another joins', async () => {
    const { workspace } = presetFiles();
    // What deleting the last workspace preset leaves behind.
    fs.writeFileSync(workspace, 'preset: {}\n');
    const api = mount('workspace');
    const before = (await (await api.request('/presets')).json()) as { hash: string };
    const request = { scope: 'workspace:repo', expectedHash: before.hash, name: 'local', description: 'Local.' };
    expect((await api.request('/presets/create', { ...request, layers: [] })).status).toBe(200);
    expect(fs.readFileSync(workspace, 'utf8')).toBe('preset:\n  local:\n    description: Local.\n    layers: []\n');
  });

  it('rolls back invalid results and preserves invalid input YAML byte for byte', async () => {
    const { host, workspace } = presetFiles();
    const api = mount('workspace');
    const invalid = await api.request('/presets/create', {
      scope: 'workspace:repo',
      name: 'bad',
      description: 'Bad.',
      layers: ['unknown'],
      expectedHash: '',
    });
    expect(invalid.status).toBe(422);
    expect(fs.existsSync(workspace)).toBe(false);
    const hostApi = mount('host');
    const before = (await (await hostApi.request('/presets')).json()) as { hash: string };
    expect(
      (
        await hostApi.request('/presets/create', {
          scope: 'host',
          name: 'bad',
          description: 'Bad.',
          layers: ['unknown'],
          expectedHash: before.hash,
        })
      ).status,
    ).toBe(422);
    expect(fs.readFileSync(host, 'utf8')).toBe(handWrittenModes);
    fs.writeFileSync(workspace, '# broken\npreset: [\n');
    expect(
      (
        await api.request('/presets/create', {
          scope: 'workspace:repo',
          name: 'new',
          description: 'New.',
          expectedHash: createHash('sha256').update('# broken\npreset: [\n').digest('hex'),
        })
      ).status,
    ).toBe(422);
    expect(fs.readFileSync(workspace, 'utf8')).toBe('# broken\npreset: [\n');
  });

  it('reads and writes dotted key segments via structured keyPath query params and rejects malformed keyPaths', async () => {
    const hostApi = mount('host');
    const before = (await (await hostApi.request('/')).json()) as SettingsWireConfigView;
    const keyPath = ['subagents', 'agents', 'pkg.agent', 'model'];
    const put = await hostApi.request('/value', {
      repoRoot: '',
      scope: 'host',
      edits: [{ keyPath, value: 'anthropic/claude-sonnet-5-5' }],
      expectedHash: before.hashes.host,
    });
    expect(put.status).toBe(200);
    const written = (await put.json()) as SettingsWireConfigView;
    expect(written.values['subagents.agents.pkg.agent.model']).toMatchObject({
      value: 'anthropic/claude-sonnet-5-5',
      origin: 'host',
    });

    const query = new URLSearchParams();
    query.append('keyPath', JSON.stringify(keyPath));
    const read = await hostApi.request(`/?${query.toString()}`);
    expect(read.status).toBe(200);
    const view = (await read.json()) as SettingsWireConfigView;
    expect(view.values['subagents.agents.pkg.agent.model']).toMatchObject({
      value: 'anthropic/claude-sonnet-5-5',
      origin: 'host',
    });

    for (const bad of ['not-json', '[]', '[""]', '[1]', '{}']) {
      const badQuery = new URLSearchParams([['keyPath', bad]]);
      expect((await hostApi.request(`/?${badQuery.toString()}`)).status).toBe(400);
    }
  });
});
