import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const configMocks = vi.hoisted(() => ({
  loadDomainsAsync: vi.fn(async () => ({ defaultDomains: [] })),
  readPresetsConfig: vi.fn(async () => ({ defaultPreset: 'minimal' })),
  loadProfileCatalogAsync: vi.fn(async () => ({ profiles: [] }) as { profiles: []; defaultProfile?: string }),
}));

vi.mock('@agimon-ai/po-config/domains', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/domains')>()),
  loadDomainsAsync: configMocks.loadDomainsAsync,
}));
vi.mock('@agimon-ai/po-config/presets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/presets')>()),
  readPresetsConfig: configMocks.readPresetsConfig,
}));
vi.mock('@agimon-ai/po-config/profiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/profiles')>()),
  loadProfileCatalogAsync: configMocks.loadProfileCatalogAsync,
}));

const { resolveHarnessOptions } = await import('../../src/cli/harnessOptions');

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-harness-options-')));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  // clearAllMocks keeps implementations, so a throwing or defaulting catalog must not leak between tests.
  configMocks.loadProfileCatalogAsync.mockImplementation(async () => ({ profiles: [] }));
});

describe('resolveHarnessOptions', () => {
  it('uses an unconfigured working directory as its configuration root', async () => {
    const cwd = temporaryDirectory();

    const options = await resolveHarnessOptions({ args: ['--cwd', cwd], environment: {}, cwd });

    expect(options.repoRoot).toBe(cwd);
    expect(options.cwd).toBe(cwd);
    expect(configMocks.readPresetsConfig).toHaveBeenCalledWith(
      expect.any(Object),
      cwd,
      expect.any(Object),
      expect.objectContaining({ homeDirectory: expect.any(String), environment: {}, path: expect.any(Object) }),
    );
    expect(configMocks.loadDomainsAsync).toHaveBeenCalledWith(
      expect.any(Object),
      cwd,
      expect.any(Object),
      expect.any(String),
      {},
      undefined,
      expect.any(Object),
    );
  });

  it('continues to use the nearest configured repository for a nested working directory', async () => {
    const root = temporaryDirectory();
    const cwd = path.join(root, 'packages', 'app');
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(cwd, { recursive: true });

    const options = await resolveHarnessOptions({ args: ['--cwd', cwd], environment: {}, cwd });

    expect(options.repoRoot).toBe(root);
    expect(options.cwd).toBe(cwd);
    expect(configMocks.readPresetsConfig).toHaveBeenCalledWith(
      expect.any(Object),
      root,
      expect.any(Object),
      expect.objectContaining({ homeDirectory: expect.any(String), environment: {}, path: expect.any(Object) }),
    );
    expect(configMocks.loadDomainsAsync).toHaveBeenCalledWith(
      expect.any(Object),
      root,
      expect.any(Object),
      expect.any(String),
      {},
      undefined,
      expect.any(Object),
    );
  });

  it('records the canonical repository root when the working directory is reached through a symlink', async () => {
    const root = temporaryDirectory();
    const checkout = path.join(root, 'checkout');
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
    const link = path.join(root, 'link');
    fs.symlinkSync(checkout, link);

    const options = await resolveHarnessOptions({ args: ['--cwd', link], environment: {}, cwd: link });

    // Saved sessions reopen only when this matches the server's realpath of the checkout.
    expect(options.repoRoot).toBe(checkout);
  });

  it('keeps inherited selections inside their workspace when opening another checkout', async () => {
    const home = temporaryDirectory();
    const source = temporaryDirectory();
    const target = temporaryDirectory();
    fs.mkdirSync(path.join(source, '.git'));
    fs.mkdirSync(path.join(target, '.po'));
    fs.writeFileSync(
      path.join(target, '.po', 'config.yaml'),
      'selection:\n  domains: [writing]\n  preset: editor\n  profile: author\n',
    );
    const environment = {
      HOME: home,
      PO_ROOT: source,
      PO_DOMAINS: 'development',
      PO_PRESET: 'coding',
      PO_PROFILE: 'developer',
    };
    const open = (root: string, ...flags: string[]) =>
      resolveHarnessOptions({ cwd: source, args: ['--cwd', root, ...flags], environment });

    const other = await open(target);
    expect(other).toMatchObject({ repoRoot: target, domains: ['writing'], preset: 'editor', profile: 'author' });
    expect(other.environment).toEqual({ HOME: home });
    expect((await open(target, '--domains', 'review')).domains).toEqual(['review']);
    expect(await open(source)).toMatchObject({ domains: ['development'], preset: 'coding', profile: 'developer' });
  });

  it('reads a worktree checkout configuration from its workspace root', async () => {
    const workspaceRoot = temporaryDirectory();
    const checkout = temporaryDirectory();
    fs.mkdirSync(path.join(checkout, '.git'));

    const options = await resolveHarnessOptions({
      args: ['--cwd', checkout],
      environment: {},
      cwd: checkout,
      configRoot: workspaceRoot,
    });

    expect(options.repoRoot).toBe(checkout);
    expect(options.configRoot).toBe(workspaceRoot);
    expect(configMocks.readPresetsConfig).toHaveBeenCalledWith(
      expect.any(Object),
      workspaceRoot,
      expect.any(Object),
      expect.objectContaining({ homeDirectory: expect.any(String), environment: {}, path: expect.any(Object) }),
    );
    expect(configMocks.loadDomainsAsync).toHaveBeenCalledWith(
      expect.any(Object),
      workspaceRoot,
      expect.any(Object),
      expect.any(String),
      {},
      undefined,
      expect.any(Object),
    );
    expect(configMocks.readPresetsConfig).not.toHaveBeenCalledWith(
      expect.any(Object),
      checkout,
      expect.any(Object),
      expect.objectContaining({ homeDirectory: expect.any(String), environment: {}, path: expect.any(Object) }),
    );
  });

  it('starts on the repository default profile, and lets a run override it', async () => {
    const cwd = temporaryDirectory();
    configMocks.loadProfileCatalogAsync.mockResolvedValue({ profiles: [], defaultProfile: 'ponytail' });

    expect((await resolveHarnessOptions({ args: ['--cwd', cwd], environment: {}, cwd })).profile).toBe('ponytail');
    expect(
      (await resolveHarnessOptions({ args: ['--cwd', cwd, '--profile', 'caveman'], environment: {}, cwd })).profile,
    ).toBe('caveman');
    // A nested run stays on the persona its parent chose.
    expect(
      (await resolveHarnessOptions({ args: ['--cwd', cwd], environment: { PO_PROFILE: 'caveman' }, cwd })).profile,
    ).toBe('caveman');
  });
  describe('catalog default profile priority', () => {
    const malformedCatalog = async (): Promise<never> => {
      throw new Error('profiles.defaultProfile in profiles.yaml must be a non-empty string');
    };

    it('does not read the catalog when --profile already names a profile', async () => {
      const cwd = temporaryDirectory();
      const home = temporaryDirectory();
      configMocks.loadProfileCatalogAsync.mockImplementation(malformedCatalog);

      const options = await resolveHarnessOptions({
        args: ['--cwd', cwd, '--profile', 'caveman'],
        environment: { HOME: home },
        cwd,
      });

      expect(options.profile).toBe('caveman');
      expect(configMocks.loadProfileCatalogAsync).not.toHaveBeenCalled();
    });

    it('does not read the catalog when a parent session already chose a profile', async () => {
      const cwd = temporaryDirectory();
      const home = temporaryDirectory();
      configMocks.loadProfileCatalogAsync.mockImplementation(malformedCatalog);

      const options = await resolveHarnessOptions({
        args: ['--cwd', cwd],
        environment: { HOME: home, PO_PROFILE: 'caveman' },
        cwd,
      });

      expect(options.profile).toBe('caveman');
      expect(configMocks.loadProfileCatalogAsync).not.toHaveBeenCalled();
    });

    it('does not read the catalog when config.yaml selects a profile, even one no file defines', async () => {
      const cwd = temporaryDirectory();
      const home = temporaryDirectory();
      fs.mkdirSync(path.join(cwd, '.po'));
      fs.writeFileSync(path.join(cwd, '.po', 'config.yaml'), 'selection:\n  profile: mailbox\n');
      configMocks.loadProfileCatalogAsync.mockImplementation(malformedCatalog);

      const options = await resolveHarnessOptions({ args: ['--cwd', cwd], environment: { HOME: home }, cwd });

      expect(options.profile).toBe('mailbox');
      expect(configMocks.loadProfileCatalogAsync).not.toHaveBeenCalled();
    });

    it('reads the catalog default when nothing higher selects, and a malformed catalog stays fatal', async () => {
      const cwd = temporaryDirectory();
      const home = temporaryDirectory();
      configMocks.loadProfileCatalogAsync.mockResolvedValue({ profiles: [], defaultProfile: 'mailbox' });

      const options = await resolveHarnessOptions({ args: ['--cwd', cwd], environment: { HOME: home }, cwd });

      expect(options.profile).toBe('mailbox');
      expect(configMocks.loadProfileCatalogAsync).toHaveBeenCalledTimes(1);

      configMocks.loadProfileCatalogAsync.mockImplementation(malformedCatalog);
      await expect(resolveHarnessOptions({ args: ['--cwd', cwd], environment: { HOME: home }, cwd })).rejects.toThrow(
        'must be a non-empty string',
      );
    });
  });

  it('preserves an explicit execution environment without adding selection defaults', async () => {
    const cwd = temporaryDirectory();
    const environment = Object.freeze({ LOG_SINK_INSTANCE: 'global' });

    const options = await resolveHarnessOptions({ args: ['--cwd', cwd], environment, cwd });

    expect(options.environment).toBe(environment);
    vi.stubEnv('PO_ROOT', undefined);
    vi.stubEnv('PO_STATE', undefined);
    const ambient = await resolveHarnessOptions({ args: ['--cwd', cwd], cwd });
    expect(ambient.environment === undefined).toBe(true);
  });
});
