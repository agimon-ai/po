import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  applyProfileEnvironment,
  buildPersonaPromptAsync,
  listProfileNamesAsync,
  loadProfilesAsync,
  replaceProfileEnvironment,
  resolveProfileAsync,
} from '@agimon-ai/po-config/profiles';
import { PO_MCP_SESSION_ENV_VAR } from '@agimon-ai/po-core/mcpSession';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import type { HarnessOptions } from '../../src/composition/types/harness';
import { buildHarnessContext, resolveHarnessProfile } from '../../src/exports/harnessContext';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

let root: string;
function profileArgs() {
  return [BACKGROUND_CONTEXT, path.join(root, 'home'), {}, cliHost.path] as const;
}
function loadProfiles() {
  return loadProfilesAsync(cliHost.files(root), root, ...profileArgs());
}
function resolveProfile(name: string) {
  return resolveProfileAsync(cliHost.files(root), root, name, ...profileArgs());
}

function writeProfiles(body: string): void {
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(path.join(root, '.po', 'profiles.yaml'), body);
}

/** Installs a package into the shared runtime of a Po home kept inside the test root. */
function writeManagedExtensionPackage(name: string): void {
  const poHome = path.join(root, '.po-home');
  vi.stubEnv('PO_HOME', poHome);
  const packageRoot = path.join(poHome, 'runtime', 'node_modules', ...name.split('/'));
  fs.mkdirSync(path.join(packageRoot, 'dist', 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'dist', 'extensions', 'server.mjs'), 'export default { apply() {} };\n');
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name,
      type: 'module',
      exports: { './extensions/server': './dist/extensions/server.mjs', './package.json': './package.json' },
      poServer: { entry: './generated/server.ts', dist: './dist/extensions/server.mjs', scopes: ['session'] },
    }),
  );
}

function baseOptions(overrides: Partial<HarnessOptions> = {}): HarnessOptions {
  return {
    repoRoot: root,
    cwd: root,
    domains: ['development'],
    preset: 'copilot',
    explain: false,
    pluginDirectories: [],
    additionalDirectories: [],
    allowProtectedWrites: false,
    mcp: true,
    agents: true,
    launch: {},
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-profile-'));
  installPoFixturePackages(root);
  fs.mkdirSync(path.join(root, 'agents', 'acme', 'ada'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'acme', 'ada', 'profile.md'), 'Title: Editor');
  fs.writeFileSync(path.join(root, 'agents', 'acme', 'ada', 'SOUL.md'), 'Never invent metrics.');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('profile configuration', () => {
  it('loads sorted persona and environment profiles from one file', async () => {
    writeProfiles(`
profiles:
  writer:
    persona: agents/acme/ada
    env: {}
  editor:
    persona: agents/acme/ada
    env:
      EDITOR_MODE: strict
`);

    expect(await loadProfiles()).toEqual([
      { name: 'editor', persona: 'agents/acme/ada', personaRoot: root, env: { EDITOR_MODE: 'strict' } },
      { name: 'writer', persona: 'agents/acme/ada', personaRoot: root, env: {} },
    ]);
    expect(await listProfileNamesAsync(cliHost.files(root), root, ...profileArgs())).toEqual(['editor', 'writer']);
    expect((await resolveProfile('editor')).env).toEqual({
      EDITOR_MODE: 'strict',
    });
  });

  it('discovers profiles from configured direct-child folders', async () => {
    const profilesRoot = path.join(root, 'personas');
    fs.mkdirSync(path.join(profilesRoot, 'reviewer'), { recursive: true });
    fs.writeFileSync(path.join(profilesRoot, 'reviewer', 'AGENTS.md'), 'Review carefully.');
    writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

    expect(await loadProfiles()).toEqual([
      { name: 'reviewer', persona: 'personas/reviewer', personaRoot: root, env: {} },
    ]);
  });

  it('returns no profiles when the file is absent', async () => {
    expect(await loadProfiles()).toEqual([]);
    await expect(resolveProfile('missing')).rejects.toThrow('Unknown profile: missing');
  });

  it('rejects unsupported profile fields', async () => {
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    tools: [development]\n');
    await expect(loadProfiles()).rejects.toThrow(
      'may only set id, persona, env, integration, secrets, timezone, preset, domains, instructions, model, thinking, roles, content, external, wake, routines, objectives or peerCapabilities',
    );
  });

  it('requires a repository-local persona with readable files', async () => {
    writeProfiles('profiles:\n  editor:\n    env: {}\n');
    await expect(loadProfiles()).rejects.toThrow('must set a persona');

    writeProfiles('profiles:\n  editor:\n    persona: /tmp/persona\n');
    await expect(loadProfiles()).rejects.toThrow('relative to the config that declares it');

    writeProfiles('profiles:\n  editor:\n    persona: ../outside\n');
    await expect(loadProfiles()).rejects.toThrow('inside agents/');

    fs.mkdirSync(path.join(root, 'personas'), { recursive: true });
    fs.writeFileSync(path.join(root, 'personas', 'profile.md'), '# Wrong directory');
    writeProfiles('profiles:\n  editor:\n    persona: personas\n');
    await expect(loadProfiles()).rejects.toThrow('inside agents/');

    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/missing\n');
    await expect(loadProfiles()).rejects.toThrow('missing persona');

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-persona-'));
    try {
      fs.writeFileSync(path.join(outside, 'profile.md'), '# Outside');
      fs.symlinkSync(outside, path.join(root, 'agents', 'acme', 'linked'), 'dir');
      writeProfiles('profiles:\n  editor:\n    persona: agents/acme/linked\n');
      await expect(loadProfiles()).rejects.toThrow('inside agents/');

      const linkedFilePersona = path.join(root, 'agents', 'acme', 'linked-file');
      fs.mkdirSync(linkedFilePersona);
      fs.symlinkSync(path.join(outside, 'profile.md'), path.join(linkedFilePersona, 'profile.md'));
      writeProfiles('profiles:\n  editor:\n    persona: agents/acme/linked-file\n');
      await expect(loadProfiles()).rejects.toThrow('Persona file must stay inside');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }

    fs.mkdirSync(path.join(root, 'agents', 'acme', 'empty'), { recursive: true });
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/empty\n');
    await expect(loadProfiles()).rejects.toThrow('no readable persona files');
  });

  it('requires a profiles mapping and string environment values', async () => {
    writeProfiles('profiles: []\n');
    await expect(loadProfiles()).rejects.toThrow('must contain a profiles mapping');

    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    env: nope\n');
    await expect(loadProfiles()).rejects.toThrow('env must be a string mapping');

    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    env:\n      RETRIES: 2\n');
    await expect(loadProfiles()).rejects.toThrow('env.RETRIES must be a string');

    writeProfiles('profiles: {}\nunexpected: true\n');
    await expect(loadProfiles()).rejects.toThrow('may only contain profiles');
  });
});

describe('persona prompt', () => {
  it('concatenates the persona files that exist', async () => {
    const prompt = await buildPersonaPromptAsync(
      cliHost.files(root),
      root,
      'agents/acme/ada',
      BACKGROUND_CONTEXT,
      cliHost.path,
    );
    expect(prompt).toContain('Title: Editor');
    expect(prompt).toContain('Never invent metrics.');
    expect(prompt).toContain('agents/acme/ada');
  });

  it('returns undefined when no persona files contain text', async () => {
    fs.mkdirSync(path.join(root, 'agents', 'acme', 'empty'), { recursive: true });
    expect(
      await buildPersonaPromptAsync(cliHost.files(root), root, 'agents/acme/empty', BACKGROUND_CONTEXT, cliHost.path),
    ).toBeUndefined();
  });
});

describe('profile environment', () => {
  it('uses profile values only as defaults', () => {
    const environment = { EXISTING: 'caller' };
    const applied = applyProfileEnvironment(environment, { EXISTING: 'profile', ADDED: 'profile' });

    expect(environment).toEqual({ EXISTING: 'caller', ADDED: 'profile' });
    expect(applied).toEqual({ ADDED: 'profile' });
  });

  it('replaces only values contributed by the previous profile', () => {
    const environment = { OLD: 'old-profile', CALLER: 'caller' };
    const applied = replaceProfileEnvironment(
      environment,
      { OLD: 'old-profile' },
      { OLD: 'new-profile', CALLER: 'new-profile', ADDED: 'new-profile' },
    );

    expect(environment).toEqual({ OLD: 'new-profile', CALLER: 'caller', ADDED: 'new-profile' });
    expect(applied).toEqual({ OLD: 'new-profile', ADDED: 'new-profile' });
  });
});

describe('resolveHarnessProfile', () => {
  it('resolves only the singular selected profile without changing domains', async () => {
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    env:\n      EDITOR_MODE: strict\n');
    const options = baseOptions({ profile: 'editor', domains: ['development', 'qa'] });

    expect(await resolveHarnessProfile(options)).toEqual({
      name: 'editor',
      persona: 'agents/acme/ada',
      personaRoot: root,
      env: { EDITOR_MODE: 'strict' },
    });
    expect(options.domains).toEqual(['development', 'qa']);
  });

  it('returns undefined when no profile is selected', async () => {
    expect(await resolveHarnessProfile(baseOptions())).toBeUndefined();
  });

  it('discovers layer-owned MCP and Workflow packages when MCP projection is disabled', async () => {
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'domains.yaml'),
      'domains:\n  development:\n    plugins: []\naliases: {}\n',
    );
    fs.writeFileSync(
      path.join(root, '.po', 'presets.yaml'),
      `layers:
  workflow:
    packages: ["@agimon-ai/po-workflow"]
  mcp:
    packages: ["@agimon-ai/po-mcp"]
defaultPreset: copilot
preset:
  copilot:
    description: Test feature composition.
    layers: [workflow, mcp]
`,
    );
    writeManagedExtensionPackage('@agimon-ai/po-workflow');
    writeManagedExtensionPackage('@agimon-ai/po-mcp');
    const inheritedMcpSession = process.env[PO_MCP_SESSION_ENV_VAR];
    process.env[PO_MCP_SESSION_ENV_VAR] = 'stale-parent-projection';

    const context = await buildHarnessContext(baseOptions({ mcp: false }));
    try {
      const plan = (
        await rootCompositions({
          root: context.options.repoRoot,
          homeDirectory: context.environment.HOME ?? os.homedir(),
          environment: context.environment,
        })
      ).find((composition) => composition.preset?.name === context.options.preset);
      expect(plan?.packageEntries).toContainEqual(
        expect.stringContaining(path.join(path.sep, 'po-workflow', 'dist', 'extensions', 'server.mjs')),
      );
      expect(plan?.packageEntries).toContainEqual(
        expect.stringContaining(path.join(path.sep, 'po-mcp', 'dist', 'extensions', 'server.mjs')),
      );
      expect(context.environment[PO_MCP_SESSION_ENV_VAR]).toBeUndefined();

      const dispatcher = fs.readFileSync(
        path.join(context.resources.agentDirectories[0]!, 'agiflow-dispatcher.md'),
        'utf8',
      );
      expect(dispatcher).toContain('name: agiflow-dispatcher');
      expect(dispatcher).not.toContain('@agimon-ai/po-workflow');
      expect(dispatcher).not.toContain('extensions:');
    } finally {
      await context.cleanup();
      if (inheritedMcpSession === undefined) delete process.env[PO_MCP_SESSION_ENV_VAR];
      else process.env[PO_MCP_SESSION_ENV_VAR] = inheritedMcpSession;
    }
  });

  it('clears an inherited persona file when no profile is selected', async () => {
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'domains.yaml'),
      'domains:\n  development:\n    plugins: []\naliases: {}\n',
    );
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), 'layers: {}\npreset:\n  copilot: []\n');
    process.env.PO_PERSONA_FILE = '/tmp/stale-persona.md';
    const inheritedNxDaemon = process.env.NX_DAEMON;
    delete process.env.NX_DAEMON;

    const context = await buildHarnessContext(baseOptions({ mcp: false, agents: false }));
    try {
      expect(context.environment.PO_PERSONA_FILE).toBeUndefined();
      expect(context.environment.NX_DAEMON).toBe('false');
      expect(context.profile).toBeUndefined();
    } finally {
      await context.cleanup();
      delete process.env.PO_PERSONA_FILE;
      if (inheritedNxDaemon === undefined) delete process.env.NX_DAEMON;
      else process.env.NX_DAEMON = inheritedNxDaemon;
    }
  });
  it('builds from the supplied environment without mutating it or inheriting process-only values', async () => {
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'domains.yaml'),
      'domains:\n  development:\n    plugins: []\naliases: {}\n',
    );
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), 'layers: {}\npreset:\n  copilot: []\n');
    const input = Object.freeze({
      LOG_SINK_INSTANCE: 'global',
      WORKFLOW_TEST_FLAG: 'host',
      [PO_MCP_SESSION_ENV_VAR]: 'stale-parent-projection',
      PO_PERSONA_FILE: '/tmp/stale-persona.md',
    });
    const inherited = process.env.PO_TEST_PROCESS_ONLY;
    process.env.PO_TEST_PROCESS_ONLY = 'leak';

    try {
      const context = await buildHarnessContext(baseOptions({ mcp: false, agents: false, environment: input }));
      try {
        expect(context.environment.LOG_SINK_INSTANCE).toBe('global');
        expect(context.environment.WORKFLOW_TEST_FLAG).toBe('host');
        expect(context.environment.PO_TEST_PROCESS_ONLY).toBeUndefined();
        expect(context.environment[PO_MCP_SESSION_ENV_VAR]).toBeUndefined();
        expect(context.environment.PO_PERSONA_FILE).toBeUndefined();
        expect(context.environment.NX_DAEMON).toBe('false');
        expect(input[PO_MCP_SESSION_ENV_VAR]).toBe('stale-parent-projection');
        expect(input).not.toHaveProperty('PO_STATE');
      } finally {
        await context.cleanup();
      }
    } finally {
      if (inherited === undefined) delete process.env.PO_TEST_PROCESS_ONLY;
      else process.env.PO_TEST_PROCESS_ONLY = inherited;
    }
  });
});
