import { expect, it } from 'vitest';

import {
  readGlobalSettingsForm,
  setGlobalSettingsField,
  setGlobalSettingsModes,
} from '../../src/web/lib/globalSettingsYaml';

const doc = [
  '# mine',
  'modes:',
  '  - plan',
  '  - code',
  'subagents:',
  '  reviewer: {model: fast}',
  'web:',
  '  theme: dark',
  'native: {tray: true}',
  'person:',
  '  name: "Ada L"',
  '  pronouns: she',
  'voice: {language: vi}',
  '',
].join('\n');

it('reads block, flow and quoted forms', () => {
  expect(readGlobalSettingsForm(doc)).toEqual({ name: 'Ada L', language: 'vi', modes: ['plan', 'code'] });
  expect(readGlobalSettingsForm('')).toEqual({ name: '', language: '', modes: [] });
});

it('round-trips form edits while keeping other portable keys verbatim', () => {
  let next = setGlobalSettingsField(doc, 'person', 'name', 'Grace');
  next = setGlobalSettingsField(next, 'voice', 'language', 'en');
  next = setGlobalSettingsModes(next, ['help']);
  expect(next).toBe(
    [
      '# mine',
      'modes: [help]',
      'subagents:',
      '  reviewer: {model: fast}',
      'web:',
      '  theme: dark',
      'native: {tray: true}',
      'person:',
      '  name: Grace',
      '  pronouns: she',
      'voice: {language: en}',
      '',
    ].join('\n'),
  );
  expect(readGlobalSettingsForm(next)).toEqual({ name: 'Grace', language: 'en', modes: ['help'] });
});

it('adds missing blocks, quotes unsafe values and removes cleared fields', () => {
  const added = setGlobalSettingsField('web: {}\n', 'person', 'name', 'yes');
  expect(added).toBe('web: {}\nperson:\n  name: "yes"\n');
  expect(readGlobalSettingsForm(added).name).toBe('yes');
  expect(setGlobalSettingsField(added, 'person', 'name', '')).toBe('web: {}\n');
  expect(setGlobalSettingsField('', 'voice', 'language', 'en')).toBe('voice:\n  language: en\n');
  expect(setGlobalSettingsModes('', ['plan'])).toBe('modes: [plan]\n');
});

test('leaves a per-mode modes mapping for the YAML editor', () => {
  const mapping = 'modes:\n  planning:\n    main:\n      model: opus\n';
  expect(setGlobalSettingsModes(mapping, ['plan'])).toBe(mapping);
  expect(setGlobalSettingsModes('modes:\n  - code\n', ['plan'])).toBe('modes: [plan]\n');
});
