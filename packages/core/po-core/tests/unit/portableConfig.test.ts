import { describe, expect, it } from 'vitest';

import {
  readPersonBlock,
  invalidPortableConfigValues,
  isPortableConfigKey,
  nonPortableConfigYaml,
  withPersonBlock,
} from '../../src/services/portableConfig';

describe('portable config keys', () => {
  it('allows model, UI and voice language preferences and refuses machine-local keys', () => {
    for (const key of [
      'modes.planning.main.model',
      'subagents.model',
      'web.template',
      'native.template',
      'voice.language',
      'person.name',
      'person.aboutMe',
    ])
      expect(isPortableConfigKey(key.split('.')), key).toBe(true);
    for (const key of [
      'web.port',
      'web.headlessPort',
      'server.watchPackages',
      'computerUse.enabled',
      'desktopEnvironment.set.HOME',
      'editor.command',
      'browse.engine',
      'ios.helperPath',
      'voice.adapters.whisper-cpp.binary',
      'voice.mode',
      'modes.planning.plansDirectory',
      'projectTrust',
      'selection.preset',
    ])
      expect(isPortableConfigKey(key.split('.')), key).toBe(false);
    expect(isPortableConfigKey([])).toBe(false);
  });

  it('names non-portable leaves of a YAML document and refuses non-mappings', () => {
    expect(nonPortableConfigYaml('')).toEqual([]);
    expect(
      nonPortableConfigYaml('web:\n  template: po-template-elegant\nsubagents:\n  fallbackModels: [a, b]\n'),
    ).toEqual([]);
    expect(nonPortableConfigYaml('voice:\n  language: fr\n  mode: live\neditor:\n  command: code\n')).toEqual([
      'voice.mode',
      'editor.command',
    ]);
    expect(() => nonPortableConfigYaml('- a list\n')).toThrow('YAML mapping');
    expect(() => nonPortableConfigYaml('web: [unclosed\n')).toThrow();
  });
});

describe('withPersonBlock', () => {
  const around = '# mine\nmodes:\n  a:   1 # keep spacing\n';
  const after = '\n# about voice\nvoice: { language: en }\n';

  it('replaces only the person block and keeps every other byte', () => {
    const content = `${around}person:\n  name: Old # gone\n  role: x\n${after}`;
    expect(withPersonBlock(content, { name: 'Ada', aboutMe: '' })).toBe(
      `${around}person:\n  name: Ada\n  aboutMe: ""\n${after}`,
    );
    expect(withPersonBlock(content, null)).toBe(`${around}${after}`);
    expect(withPersonBlock('person:\nmodes: {}\n', { name: 'Ada' })).toBe('person:\n  name: Ada\nmodes: {}\n');
  });

  it('appends a missing block, leaves text alone when there is nothing to remove, and refuses non-mappings', () => {
    expect(withPersonBlock('', { name: 'Ada' })).toBe('person:\n  name: Ada\n');
    expect(withPersonBlock('web:\n  template: x', { name: 'Ada' })).toBe('web:\n  template: x\nperson:\n  name: Ada\n');
    expect(withPersonBlock(around, null)).toBe(around);
    expect(() => withPersonBlock('{ web: { template: x }, person: { name: Old } } # keep', null)).toThrow('flow-style');
    expect(() => withPersonBlock('{web: {template: test}, person: {name: Old}} # comment', { name: 'Ada' })).toThrow(
      'flow-style',
    );
    expect(() => withPersonBlock('- a\n', { name: 'Ada' })).toThrow('YAML mapping');
  });
});

it('keeps missing, null, empty and explicit blank person fields distinct', () => {
  expect(readPersonBlock('web: {}')).toBeUndefined();
  expect(readPersonBlock('person:')).toBeUndefined();
  expect(readPersonBlock('person: {}')).toEqual({});
  expect(readPersonBlock('person: {name: ""}')).toEqual({ name: '' });
  expect(() => readPersonBlock('person: {name: 3}')).toThrow();
});

it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty'])(
  'refuses inherited object name %s as a person field in reads, validation and patches',
  (field) => {
    const person = { [field]: 'not a supported person field' };
    const yaml = `person:\n  ${field}: not a supported person field\n`;
    expect(invalidPortableConfigValues(yaml)).toEqual([`person.${field}`]);
    expect(() => readPersonBlock(yaml)).toThrow('Invalid person field');
    const original = '# keep this comment\nvoice: {language: en}\n';
    expect(() => withPersonBlock(original, person)).toThrow();
  },
);

it('lets models.defaultTier travel while the rest of models stays host-only', () => {
  expect(isPortableConfigKey(['models', 'defaultTier'])).toBe(true);
  for (const key of ['tiers', 'default', 'pinned', 'thinking'])
    expect(isPortableConfigKey(['models', key]), key).toBe(false);
  expect(nonPortableConfigYaml('models:\n  defaultTier: fast\n  default: a/b\n')).toEqual(['models.default']);
  expect(invalidPortableConfigValues('models: {defaultTier: fast}')).toEqual([]);
  expect(invalidPortableConfigValues('models: {defaultTier: huge}')).toEqual(['models.defaultTier']);
});
