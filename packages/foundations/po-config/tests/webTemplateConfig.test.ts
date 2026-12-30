import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readPoConfigLayers } from '../src/services/config';
import { globalPoConfigPath, repositoryPoConfigPath } from '../src/services/config';
import { configScopeOf, mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';
import { writePoConfigValuesAsync } from '../src/services/configWriter';
import { testFs, ioContext } from './testFs';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const parse = (text: string) => parsePoConfig(text, 'config.yaml');

describe('web template configuration', () => {
  it('keeps listener ports and source watching host-only with strict scalar validation', () => {
    const host = parse('web: { port: 0, headlessPort: 65535 }\nserver: { watchPackages: false }');
    expect(mergePoConfigs(host, parse('web: { template: acme-reader }'))).toMatchObject({
      web: { port: 0, headlessPort: 65535 },
      server: { watchPackages: false },
    });
    for (const key of ['port', 'headlessPort']) {
      expect(configScopeOf(['web', key])).toBe('host');
      for (const value of ['-1', '65536', '1.5', '"7533"', '"75x"', '.nan', 'true', 'null'])
        expect(() => parse(`web: { ${key}: ${value} }`)).toThrow(`web.${key}`);
      expect(() => mergePoConfigs(parse(''), parse(`web: { ${key}: 0 }`))).toThrow('host-only');
    }
    expect(configScopeOf(['server', 'watchPackages'])).toBe('host');
    for (const value of ['"false"', '0', 'null'])
      expect(() => parse(`server: { watchPackages: ${value} }`)).toThrow('server.watchPackages');
    expect(() => parse('server: { typo: true }')).toThrow();
    expect(() => mergePoConfigs(parse(''), parse('server: { watchPackages: false }'))).toThrow('host-only');
  });

  it('validates host-only server.logLevel with canonical levels and aliases', () => {
    expect(configScopeOf(['server', 'logLevel'])).toBe('host');
    expect(parse('server: { logLevel: debug }').server).toEqual({ logLevel: 'debug' });
    expect(parse('server: { logLevel: WARNING }').server).toEqual({ logLevel: 'warn' });
    expect(parse('server: { logLevel: silent }').server).toEqual({ logLevel: 'none' });
    expect(mergePoConfigs(parse('server: { logLevel: warn }'), parse('')).server).toEqual({ logLevel: 'warn' });
    for (const value of ['"verbose"', '123', 'true', 'null']) {
      expect(() => parse(`server: { logLevel: ${value} }`)).toThrow('server.logLevel');
    }
    expect(() => mergePoConfigs(parse(''), parse('server: { logLevel: debug }'))).toThrow('host-only');
  });

  it('accepts third-party identifiers without depending on an installed browser registry', () => {
    expect(parse('web:\n  template: acme-reader\n').web).toEqual({ template: 'acme-reader' });
    expect(configScopeOf(['web', 'template'])).toBe('host');
    expect(configScopeOf(['native', 'template'])).toBe('host');
  });

  it.each([
    'web: []',
    'web: { template: 3 }',
    'web: { template: "" }',
    'web: { template: "../layout" }',
    'web: { source: x }',
  ])('rejects malformed configuration: %s', (text) => {
    expect(() => parse(text)).toThrow();
  });

  it('keeps the template host-only and ignores a stale repository declaration without failing', () => {
    const global = parse('web: { template: po-template-advanced }');
    expect(mergePoConfigs(global, parse('web: { template: po-template-elegant }')).web?.template).toBe(
      'po-template-advanced',
    );
    expect(mergePoConfigs(parse(''), parse('web: { template: po-template-elegant }')).web?.template).toBeUndefined();
    expect(mergePoConfigs(global, parse('web: {}')).web?.template).toBe('po-template-advanced');
    expect(mergePoConfigs(global, parse('')).web?.template).toBe('po-template-advanced');
    expect(mergePoConfigs(parse(''), parse('')).web).toBeUndefined();
  });

  it('reads native.template independently of web.template, with the same rules and merge', () => {
    const both = parse('web: { template: po-template-elegant }\nnative: { template: po-template-advanced }');
    expect(both.web).toEqual({ template: 'po-template-elegant' });
    expect(both.native).toEqual({ template: 'po-template-advanced' });
    expect(() => parse('native: { template: "../layout" }')).toThrow(/native\.template/);
    expect(() => parse('native: { source: x }')).toThrow();
    const global = parse('native: { template: po-template-advanced }');
    expect(mergePoConfigs(global, parse('native: {}')).native?.template).toBe('po-template-advanced');
    expect(mergePoConfigs(global, parse('native: { template: acme-phone }')).native?.template).toBe(
      'po-template-advanced',
    );
    expect(mergePoConfigs(parse(''), parse('')).native).toBeUndefined();
  });

  it('reads web.backdrop as none or <pluginId>/<fillId>, repository over global, web only', () => {
    expect(parse('web: { backdrop: backdrop-bamboo/bamboo }').web).toEqual({ backdrop: 'backdrop-bamboo/bamboo' });
    expect(parse('web: { backdrop: none }').web).toEqual({ backdrop: 'none' });
    for (const bad of ['bamboo', '../x/y', 'a/b/c', 'Acme/Sky', '""'])
      expect(() => parse(`web: { backdrop: ${bad} }`)).toThrow(/web\.backdrop/);
    expect(() => parse('native: { backdrop: none }')).toThrow();
    const global = parse('web: { template: po-template-desktop, backdrop: backdrop-bamboo/bamboo }');
    const merged = mergePoConfigs(global, parse('web: { backdrop: none }')).web;
    expect(merged).toEqual({ template: 'po-template-desktop', backdrop: 'none' });
    expect(mergePoConfigs(global, parse('web: {}')).web?.backdrop).toBe('backdrop-bamboo/bamboo');
  });
  it('persists and clears the host default and ignores a repository template', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-template-config-'));
    directories.push(directory);
    const home = path.join(directory, 'home');
    const repo = path.join(directory, 'repo');
    const global = globalPoConfigPath(home, undefined, path);
    const local = repositoryPoConfigPath(repo, undefined, path);
    fs.mkdirSync(path.dirname(global), { recursive: true });
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(global, '# preserve\neditor:\n  command: vim\n');
    fs.writeFileSync(local, 'web:\n  template: po-template-elegant\n');

    await writePoConfigValuesAsync(
      testFs,
      global,
      [{ keyPath: ['web', 'template'], value: 'po-template-advanced' }],
      ioContext,
      { scope: 'host', path },
    );
    let view = await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined });
    expect(view.valueAt(['web', 'template'])).toBe('po-template-advanced');
    expect(view.originOf(['web', 'template'])).toBe('host');
    await writePoConfigValuesAsync(testFs, global, [{ keyPath: ['web', 'template'] }], ioContext, {
      scope: 'host',
      path,
    });
    view = await readPoConfigLayers(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined });
    expect(view.valueAt(['web', 'template'])).toBeUndefined();
    expect(fs.readFileSync(global, 'utf8')).toContain('# preserve');
    expect(fs.readFileSync(global, 'utf8')).toContain('command: vim');
  });
});
