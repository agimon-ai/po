import { expect, it } from 'vitest';

import {
  globalModesEditable,
  readGlobalSettingsForm,
  setGlobalSettingsField,
  setGlobalSettingsModes,
} from '../src/services/globalSettingsYaml';

const DOC = 'subagents:\n  max: 3\nweb:\n  theme: dark # kept\nnative: {}\n';

it('round-trips form edits into YAML and keeps every other key', () => {
  let yaml = setGlobalSettingsField(DOC, 'person', 'name', 'Vuong');
  yaml = setGlobalSettingsField(yaml, 'voice', 'language', 'vi');
  yaml = setGlobalSettingsModes(yaml, ['plan', 'code']);
  expect(readGlobalSettingsForm(yaml)).toEqual({ name: 'Vuong', language: 'vi', modes: ['plan', 'code'] });
  expect(yaml.startsWith(DOC.trimEnd())).toBe(true);
  expect(setGlobalSettingsField(yaml, 'voice', 'language', '')).not.toContain('voice');
});

it('leaves a per-mode modes mapping to the YAML editor', () => {
  const yaml = 'modes:\n  planning:\n    main:\n      model: x\n';
  expect(globalModesEditable(yaml)).toBe(false);
  expect(setGlobalSettingsModes(yaml, ['plan'])).toBe(yaml);
  expect(globalModesEditable('web: {}\n')).toBe(true);
  expect(globalModesEditable('modes: [plan]\n')).toBe(true);
});
