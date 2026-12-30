import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { mergePiSettings, piSettingsPath } from '@agimon-ai/po-contract/piSettings';
import { loadRuntimeCliLocale, removePoPiSettings } from '@agimon-ai/po-host-node/piSettings';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AMBIENT_EXTENSION_FILTER,
  DISABLED_PI_BUILTINS,
  PO_EXTENSION,
  piAgentDirectory,
  poHomeDirectory,
} from '../../../src/exports/piSettings';

const UPDATE = {
  themePath: '/agent/themes/po-dark.json',
  themeName: 'po-dark',
};

const temporaryRoots: string[] = [];

function readSettings(agentDirectory: string): unknown {
  return JSON.parse(fs.readFileSync(piSettingsPath(agentDirectory), 'utf8'));
}

function makeDirectory(settings?: string): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-settings-')));
  temporaryRoots.push(directory);
  if (settings !== undefined) fs.writeFileSync(piSettingsPath(directory), settings);
  return directory;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('uses bundled CLI catalogs only if the requested language pack is installed', async () => {
  const home = makeDirectory();
  const environment = { PO_LANG: 'zh_Hans_CN.UTF-8' };
  const catalogs = { 'zh-CN': { 'cli.test.title': '本地目录' } };
  const load = () => loadRuntimeCliLocale(environment, home, catalogs);
  expect((await load())('cli.test.title', 'English')).toBe('English');

  const pack = path.join(home, '.po', 'runtime', 'node_modules', '@agimon-ai', 'po-lang-zh');
  fs.mkdirSync(pack, { recursive: true });
  fs.writeFileSync(path.join(pack, 'package.json'), JSON.stringify({ exports: { './cli': './cli.cjs' } }));
  fs.writeFileSync(
    path.join(pack, 'cli.cjs'),
    "exports.locale = 'zh-CN'; exports.messages = { 'cli.test.title': '旧目录' };",
  );
  const t = await load();
  expect(t('cli.test.title', 'English')).toBe('本地目录');
  expect(t('cli.test.missing', 'Hello {name}', { name: 'Po' })).toBe('Hello Po');
  const legacy = await loadRuntimeCliLocale(environment, home);
  expect(legacy('cli.test.title', 'English')).toBe('旧目录');
});
describe('poHomeDirectory', () => {
  it('defaults to ~/.po and honors PO_HOME, resolving a relative override against home', () => {
    expect(poHomeDirectory('/home/test', {}, path)).toBe(path.join('/home/test', '.po'));
    expect(poHomeDirectory('/home/test', { PO_HOME: '  ' }, path)).toBe(path.join('/home/test', '.po'));
    expect(poHomeDirectory('/home/test', { PO_HOME: '/srv/po' }, path)).toBe('/srv/po');
    expect(poHomeDirectory('/home/test', { PO_HOME: '~' }, path)).toBe('/home/test');
    expect(poHomeDirectory('/home/test', { PO_HOME: '~/alt' }, path)).toBe(path.join('/home/test', 'alt'));
    expect(poHomeDirectory('/home/test', { PO_HOME: 'rel' }, path)).toBe(path.join('/home/test', 'rel'));
  });
});

describe('piAgentDirectory', () => {
  it('uses the admitted Windows path for drive and UNC overrides', () => {
    const home = 'C:\\Users\\test';
    expect(piAgentDirectory({ PO_HOME: 'D:\\po' }, home, path.win32)).toBe('D:\\po\\agent');
    expect(piAgentDirectory({ PI_CODING_AGENT_DIR: '\\\\host\\share\\pi' }, home, path.win32)).toBe(
      '\\\\host\\share\\pi',
    );
    expect(piAgentDirectory({ PO_HOME: '~/other' }, home, path.win32)).toBe('C:\\Users\\test\\other\\agent');
  });
  it("defaults under Po's home and honors Pi's environment override", () => {
    expect(piAgentDirectory({}, '/home/test', path)).toBe(path.join('/home/test', '.po', 'agent'));
    expect(piAgentDirectory({ PO_HOME: '/srv/po' }, '/home/test', path)).toBe(path.join('/srv/po', 'agent'));
    expect(piAgentDirectory({ PI_CODING_AGENT_DIR: '~' }, '/home/test', path)).toBe('/home/test');
    expect(piAgentDirectory({ PI_CODING_AGENT_DIR: '~/custom' }, '/home/test', path)).toBe(
      path.join('/home/test', 'custom'),
    );
    expect(piAgentDirectory({ PI_CODING_AGENT_DIR: '/var/pi' }, '/home/test', path)).toBe('/var/pi');
    expect(piAgentDirectory({ PI_CODING_AGENT_DIR: 'rel' }, '/home/test', path)).toBe(path.join('/home/test', 'rel'));
  });
});

describe('mergePiSettings', () => {
  it('writes the stable package entry and a portable user-theme path', () => {
    const merged = mergePiSettings({}, '/agent', UPDATE);

    expect(merged.quietStartup).toBe(true);
    expect(merged.extensions).toEqual(['@agimon-ai/po', AMBIENT_EXTENSION_FILTER, ...DISABLED_PI_BUILTINS]);
    expect(merged.themes).toEqual(['themes/po-dark.json']);
  });

  it('keeps an absolute theme path outside the Pi agent directory', () => {
    const merged = mergePiSettings({}, '/agent', {
      themePath: '/shared/themes/po-dark.json',
      themeName: UPDATE.themeName,
    });

    expect(merged.themes).toEqual(['/shared/themes/po-dark.json']);
  });

  it('enables quiet startup while leaving unrelated hand-written keys alone', () => {
    const merged = mergePiSettings({ quietStartup: false, subagents: { agentOverrides: {} } }, '/agent', UPDATE);

    expect(merged.quietStartup).toBe(true);
    expect(merged.subagents).toEqual({ agentOverrides: {} });
  });

  it('adds its stable entry without classifying other extension paths', () => {
    const existing = ['../repo/local-po.mjs', './mine.ts'];
    const merged = mergePiSettings(
      { extensions: existing, themes: ['/repo/.pi/po/po-dark.json', './mine.json'] },
      '/agent',
      UPDATE,
    );

    expect(merged.extensions).toEqual([
      '@agimon-ai/po',
      AMBIENT_EXTENSION_FILTER,
      ...DISABLED_PI_BUILTINS,
      ...existing,
    ]);
    expect(merged.themes).toEqual(['themes/po-dark.json', './mine.json']);
  });

  it('loads first without duplicating its package entry or ambient-discovery filter', () => {
    const merged = mergePiSettings(
      { extensions: ['./mine.ts', AMBIENT_EXTENSION_FILTER, '@agimon-ai/po'] },
      '/agent',
      UPDATE,
    );

    expect(merged.extensions).toEqual([
      '@agimon-ai/po',
      AMBIENT_EXTENSION_FILTER,
      ...DISABLED_PI_BUILTINS,
      './mine.ts',
    ]);
  });

  it('keeps a theme the user picked rather than reimposing the Po one', () => {
    expect(mergePiSettings({ theme: 'light' }, '/agent', UPDATE).theme).toBe('light');
    expect(mergePiSettings({}, '/agent', UPDATE).theme).toBe('po-dark');
  });
});

describe('removePoPiSettings', () => {
  const LEGACY_EXTENSION = '@agimon-ai/doompi';
  const FILTERS = [AMBIENT_EXTENSION_FILTER, ...DISABLED_PI_BUILTINS];

  function seedPoEntries(directory: string, extensions: string[]): void {
    fs.writeFileSync(
      piSettingsPath(directory),
      `${JSON.stringify({
        defaultProvider: 'anthropic',
        quietStartup: true,
        extensions,
        themes: ['themes/po-dark.json', './mine.json'],
        theme: 'po-dark',
      })}\n`,
    );
    fs.mkdirSync(path.join(directory, 'themes'));
    fs.writeFileSync(path.join(directory, 'themes', 'po-dark.json'), '{}\n');
    const dispatcher = path.join(directory, '@agimon-ai', 'po');
    fs.mkdirSync(dispatcher, { recursive: true });
    fs.writeFileSync(
      path.join(dispatcher, 'package.json'),
      `${JSON.stringify({ name: '@agimon-ai/po', poDispatcher: 1 })}\n`,
    );
  }

  it('keeps the shared filters while another distribution is registered', () => {
    const directory = makeDirectory();
    seedPoEntries(directory, [PO_EXTENSION, ...FILTERS, LEGACY_EXTENSION, './mine.ts']);

    expect(removePoPiSettings(directory)).toEqual([
      piSettingsPath(directory),
      path.join(directory, 'themes', 'po-dark.json'),
      path.join(directory, '@agimon-ai', 'po'),
    ]);

    expect(readSettings(directory)).toEqual({
      defaultProvider: 'anthropic',
      quietStartup: true,
      extensions: [...FILTERS, LEGACY_EXTENSION, './mine.ts'],
      themes: ['./mine.json'],
    });
    expect(fs.existsSync(path.join(directory, 'themes', 'po-dark.json'))).toBe(false);
    expect(fs.existsSync(path.join(directory, '@agimon-ai', 'po'))).toBe(false);
  });

  it('removes the shared filters when no other distribution remains', () => {
    const directory = makeDirectory();
    seedPoEntries(directory, [PO_EXTENSION, ...FILTERS, './mine.ts']);

    removePoPiSettings(directory);

    expect(readSettings(directory)).toMatchObject({ extensions: ['./mine.ts'], themes: ['./mine.json'] });
    expect(readSettings(directory)).not.toHaveProperty('theme');
  });

  it('keeps a user theme selection and an unmanaged package directory', () => {
    const directory = makeDirectory(
      `${JSON.stringify({ extensions: [PO_EXTENSION], themes: ['themes/po-dark.json'], theme: 'light' })}\n`,
    );
    const unmanaged = path.join(directory, '@agimon-ai', 'po');
    fs.mkdirSync(unmanaged, { recursive: true });
    fs.writeFileSync(path.join(unmanaged, 'package.json'), `${JSON.stringify({ name: '@agimon-ai/po' })}\n`);

    removePoPiSettings(directory);

    expect(readSettings(directory)).toEqual({ extensions: [], themes: [], theme: 'light' });
    expect(fs.existsSync(unmanaged)).toBe(true);
  });

  it('does nothing when no Po entry is present', () => {
    const settings = `${JSON.stringify({ extensions: [...FILTERS, LEGACY_EXTENSION] })}\n`;
    const directory = makeDirectory(settings);

    expect(removePoPiSettings(directory)).toEqual([]);
    expect(fs.readFileSync(piSettingsPath(directory), 'utf8')).toBe(settings);
    expect(removePoPiSettings(makeDirectory())).toEqual([]);
    // Non-object settings carry no Po entry, so they are left alone.
    expect(removePoPiSettings(makeDirectory('[]\n'))).toEqual([]);
  });
});
