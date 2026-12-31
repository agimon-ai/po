import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { reviewRuleSettingSchema, vibeLintConfigSchema } from '../../src/schemas/vibeLint';
import { ConfigMerger } from '../../src/services/configMerger';
import type { ReviewRule } from '../../src/types/vibeLint';

const rule = (overrides: Partial<ReviewRule> = {}): ReviewRule => ({
  severity: 'error',
  match: { subject: 'browser.form', facts: { origin: 'https://example.com' } },
  before: 'Be kind.',
  ...overrides,
});

const human = (overrides: Partial<ReviewRule> = {}) => rule({ severity: 'human', ...overrides });

describe('review config', () => {
  it('validates review rules', () => {
    expect(Schema.is(reviewRuleSettingSchema)('off')).toBe(true);
    expect(Schema.is(reviewRuleSettingSchema)(rule())).toBe(true);
    expect(
      Schema.is(reviewRuleSettingSchema)({
        severity: 'warn',
        match: { subject: 'x' },
      }),
    ).toBe(false);
    expect(Schema.is(reviewRuleSettingSchema)(human({ after: 'Looks fine.' }))).toBe(false);
    expect(Schema.is(reviewRuleSettingSchema)(human({ before: undefined, after: 'Looks fine.' }))).toBe(false);
    expect(Schema.is(reviewRuleSettingSchema)(rule({ severity: 'warn', unavailable: 'block' }))).toBe(false);
    expect(Schema.is(reviewRuleSettingSchema)(rule({ unavailable: 'block' }))).toBe(true);
    expect(Schema.is(reviewRuleSettingSchema)({ ...rule(), tools: ['x'] })).toBe(false);
    expect(Schema.is(vibeLintConfigSchema)({ reviews: { 'bad id!': rule() } })).toBe(false);
  });

  it.each([
    { tone: { severity: 'error', match: { origin: '*' }, text: 'Legacy rule.' } },
    { invalid: { severity: 'not-supported' } },
    'not a rules object',
  ])('strips unsupported legacy forms without losing lint or review config: %j', (forms) => {
    const parsed = Schema.decodeUnknownSync(vibeLintConfigSchema)({
      forms,
      rules: { 'some-rule': 'warn' },
      reviews: { tone: rule() },
    });
    expect(parsed).toEqual({ rules: { 'some-rule': 'warn' }, reviews: { tone: rule() } });
    const merged = new ConfigMerger().merge([{ config: parsed, directory: '/repo' }], [], '/repo');
    expect(merged).not.toHaveProperty('forms');
    expect(merged.rules.get('some-rule')).toBe('warn');
    expect(merged.reviews).toEqual({ tone: rule() });
    expect(Schema.decodeUnknownSync(vibeLintConfigSchema)({ forms }).reviews).toBeUndefined();
  });

  it('replaces a review rule whole by id across layers, and preserves off for inherited rules', () => {
    const merged = new ConfigMerger().merge(
      [
        { config: { reviews: { tone: rule({ before: 'Old.' }), length: rule() } }, directory: '/repo' },
        {
          config: { reviews: { tone: rule({ severity: 'warn', before: 'New.' }), length: 'off' } },
          directory: '/repo',
        },
      ],
      [],
      '/repo',
    );
    expect(merged.reviews).toEqual({ tone: rule({ severity: 'warn', before: 'New.' }), length: 'off' });
    expect(new ConfigMerger().merge([{ config: {}, directory: '/repo' }], [], '/repo').reviews).toBeUndefined();
  });
});
