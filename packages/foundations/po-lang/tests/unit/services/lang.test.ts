import { describe, expect, it } from 'vitest';

import { createLangService, resolveEnvLocale } from '../../../src/exports';

describe('po/lang service', () => {
  it('translates through registered packs, falls back to English, and unregisters', () => {
    const lang = createLangService();
    const off = lang.register('zh-cn', { 'a.hello': '你好 {name}' });
    const extra = lang.register('zh-CN', { 'a.bye': '再见' });
    expect(lang.locales()).toEqual(['zh-CN']);
    expect(lang.t('zh-Hans-CN', 'a.hello', 'Hello {name}', { name: 'Vy' })).toBe('你好 Vy');
    expect(lang.t('zh-CN', 'a.bye', 'Bye')).toBe('再见');
    expect(lang.t('zh-CN', 'a.missing', 'Missing')).toBe('Missing');
    expect(lang.t('en', 'a.hello', 'Hello {name}', { name: 'Vy' })).toBe('Hello Vy');
    expect(lang.t(undefined, 'a.bye', 'Bye')).toBe('Bye');
    off();
    expect(lang.t('zh-CN', 'a.hello', 'Hello')).toBe('Hello');
    extra();
    expect(lang.locales()).toEqual([]);
    expect(() => lang.register('not a tag!', {})).toThrow('Invalid locale tag');
  });
  it('uses the latest composition snapshot and keeps registered overrides', () => {
    let snapshot: Readonly<Record<string, Readonly<Record<string, string>>>> = { 'zh-CN': { 'a.hello': '你好' } };
    const lang = createLangService(() => snapshot);
    expect(lang.t('zh-CN', 'a.hello', 'Hello')).toBe('你好');
    const remove = lang.register('zh-CN', { 'a.hello': '您好' });
    expect(lang.t('zh-CN', 'a.hello', 'Hello')).toBe('您好');
    snapshot = { 'zh-CN': { 'a.hello': '早上好' } };
    remove();
    expect(lang.t('zh-CN', 'a.hello', 'Hello')).toBe('早上好');
    snapshot = {};
    expect(lang.locales()).toEqual([]);
    expect(lang.t('zh-CN', 'a.hello', 'Hello')).toBe('Hello');
  });
});

describe('resolveEnvLocale', () => {
  it('reads PO_LANG, then LC_ALL, LC_MESSAGES and LANG', () => {
    expect(resolveEnvLocale({ LANG: 'zh_CN.UTF-8' })).toBe('zh-CN');
    expect(resolveEnvLocale({ PO_LANG: 'en', LANG: 'zh_CN.UTF-8' })).toBe('en');
    expect(resolveEnvLocale({ LC_ALL: 'C', LANG: 'zh_CN.UTF-8' })).toBeUndefined();
    expect(resolveEnvLocale({ LC_MESSAGES: 'de_DE@euro' })).toBe('de-DE');
    expect(resolveEnvLocale({})).toBeUndefined();
  });
});
