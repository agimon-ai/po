import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  defaultSection,
  identitySection,
  personaSection,
  playbookSection,
  prepareSectionSave,
  profileSectionCopy,
  sectionIsDirty,
  settingsSection,
  splitDomains,
  validateSection,
} from '../../src/extensions/(frontend)/_components/profileSectionTypes';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const settings = {
  preset: 'copilot',
  domains: 'development',
  wakePeriod: '6h',
  wakePrompt: 'Check in on open work',
  timezone: 'Australia/Sydney',
};

describe('profile section checks', () => {
  it('accepts the values the loader accepts', () => {
    expect(validateSection(settingsSection, settings, english)).toEqual({});
    expect(validateSection(settingsSection, { ...settings, wakePeriod: '15m' }, english)).toEqual({});
    expect(validateSection(settingsSection, { ...settings, wakePeriod: '7d' }, english)).toEqual({});
  });

  it('treats an empty optional field as unset and an empty required field as missing', () => {
    expect(validateSection(settingsSection, {}, english)).toEqual({});
    expect(Object.keys(validateSection(identitySection, { displayName: '  ' }, english))).toEqual(['displayName']);
    expect(Object.keys(validateSection(personaSection, { persona: '' }, english))).toEqual(['persona']);
  });

  it('refuses a check-in period outside 15m to 7d or in the wrong shape', () => {
    for (const wakePeriod of ['14m', '8d', '0h', '1w', '6', '06h', 'six hours']) {
      expect(Object.keys(validateSection(settingsSection, { ...settings, wakePeriod }, english))).toEqual([
        'wakePeriod',
      ]);
    }
  });

  it('needs a check-in period before a check-in prompt', () => {
    const errors = validateSection(settingsSection, { ...settings, wakePeriod: '' }, english);
    expect(Object.keys(errors)).toEqual(['wakePeriod']);
    expect(errors.wakePeriod).toContain('before check-in prompt');
  });

  it('bounds the domain list and each name', () => {
    expect(splitDomains(' development, design ,, ')).toEqual(['development', 'design']);
    const tooMany = Array.from({ length: 33 }, (_, index) => `d${index}`).join(',');
    expect(Object.keys(validateSection(settingsSection, { domains: tooMany }, english))).toEqual(['domains']);
    expect(Object.keys(validateSection(settingsSection, { domains: 'development, bad name' }, english))).toEqual([
      'domains',
    ]);
  });

  it('refuses a preset, voice rate or time zone that would not load', () => {
    expect(Object.keys(validateSection(settingsSection, { preset: 'co pilot' }, english))).toEqual(['preset']);
    expect(Object.keys(validateSection(settingsSection, { timezone: 'Not/AZone' }, english))).toEqual(['timezone']);
    expect(Object.keys(validateSection(identitySection, { displayName: 'Rhea', voiceRate: 'fast' }, english))).toEqual([
      'voiceRate',
    ]);
    expect(Object.keys(validateSection(identitySection, { displayName: 'Rhea', voiceRate: '0' }, english))).toEqual([
      'voiceRate',
    ]);
  });

  it('bounds the display name like the create contract', () => {
    expect(validateSection(identitySection, { displayName: 'x'.repeat(80) }, english)).toEqual({});
    expect(Object.keys(validateSection(identitySection, { displayName: 'x'.repeat(81) }, english))).toEqual([
      'displayName',
    ]);
  });
});

describe('profile section save gate', () => {
  it('lets only a changed, valid draft reach the caller', () => {
    expect(prepareSectionSave(settingsSection, settings, settings, english)).toEqual({ ok: false, errors: {} });
    expect(prepareSectionSave(settingsSection, { ...settings, wakePeriod: '4h' }, settings, english)).toEqual({
      ok: true,
    });
  });

  it('keeps an invalid draft from the caller and says what failed', () => {
    const result = prepareSectionSave(settingsSection, { ...settings, wakePeriod: '5m' }, settings, english);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : Object.keys(result.errors)).toEqual(['wakePeriod']);
  });

  it('compares trimmed values for the dirty check', () => {
    expect(sectionIsDirty(settingsSection, { ...settings, preset: ' copilot ' }, settings)).toBe(false);
    expect(sectionIsDirty(settingsSection, { ...settings, preset: 'minimal' }, settings)).toBe(true);
  });

  it('allows clearing the personal default', () => {
    const section = defaultSection([{ value: 'rhea', label: 'Rhea' }]);
    expect(prepareSectionSave(section, { defaultProfile: '' }, { defaultProfile: 'rhea' }, english)).toEqual({
      ok: true,
    });
  });
});

it('allows an empty playbook but caps plain text size', () => {
  expect(validateSection(playbookSection, { playbook: '' }, english)).toEqual({});
  expect(validateSection(playbookSection, { playbook: 'x'.repeat(16 * 1024 + 1) }, english)).toHaveProperty('playbook');
});

it('translates metadata and validation without changing section identifiers or field values', () => {
  const chinese = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    formatMessage(
      (
        {
          'profile.section.identity': '身份',
          'profile.section.displayName': '显示名称',
          'profile.validation.required': '请填写{label}。',
        } as Record<string, string>
      )[key] ?? fallback,
      vars,
    );
  const section = profileSectionCopy(identitySection, chinese);
  expect(section.id).toBe('identity');
  expect(section.title).toBe('身份');
  expect(section.fields[0]?.key).toBe('displayName');
  expect(section.fields[0]?.label).toBe('显示名称');
  expect(validateSection(section, { displayName: '' }, chinese).displayName).toBe('请填写显示名称。');
  expect(identitySection.fields[0]?.label).toBe('Display name');
});
