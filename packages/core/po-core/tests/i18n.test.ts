import { describe, expect, it, beforeEach } from 'vitest';

import { aggregateLocale, matchLocale, personLocaleLine, translateMessage } from '../src/schemas/locale';
import { registerLocaleCatalog, resetLocaleForTests, setLocale, subscribeLocale, t } from '../src/web/services/i18n';

describe('locale helpers', () => {
  it('combines admitted catalogs, ignores absent files, and rejects conflicting keys', async () => {
    const sources = new Map([
      ['first', '{"first.title":"第一","shared.title":"共享"}'],
      ['second', '{"second.title":"第二","shared.title":"共享"}'],
    ]);
    const roots = ['second', 'untranslated', 'first'];
    const read = async (root: string) => sources.get(root);
    await expect(aggregateLocale(roots, 'zh-CN', read)).resolves.toEqual({
      'first.title': '第一',
      'second.title': '第二',
      'shared.title': '共享',
    });
    sources.set('second', '{"shared.title":"不同"}');
    await expect(aggregateLocale(roots, 'zh-CN', read)).rejects.toThrow(
      "second/locales/zh-CN.json: conflicting translation for 'shared.title' in first/locales/zh-CN.json",
    );
  });
  it('matches exact tags first, then the same language', () => {
    expect(matchLocale(['zh-cn'], ['zh-CN'])).toBe('zh-CN');
    expect(matchLocale(['zh-Hans-CN', 'en'], ['zh-CN'])).toBe('zh-CN');
    expect(matchLocale(['fr', 'not a tag'], ['zh-CN'])).toBeUndefined();
  });

  it('reads English from the inline fallback and keeps unknown placeholders', () => {
    const catalogs = { 'zh-CN': { hi: '你好 {name}' } };
    expect(translateMessage(catalogs, 'zh-CN', 'hi', 'Hi {name}', { name: 'Vuong' })).toBe('你好 Vuong');
    expect(translateMessage(catalogs, 'en-AU', 'hi', 'Hi {name}')).toBe('Hi {name}');
    expect(translateMessage(catalogs, 'zh-CN', 'missing', 'Missing')).toBe('Missing');
  });

  it('asks for a reply language only when the person reads Po in something other than English', () => {
    expect(personLocaleLine(undefined)).toBe('');
    expect(personLocaleLine('en-AU')).toBe('');
    expect(personLocaleLine('zh-CN')).toContain('(zh-CN). Reply in this language');
  });
});

describe('i18n runtime', () => {
  beforeEach(() => resetLocaleForTests());

  it('notifies imperative consumers only when locale changes and disposes them', () => {
    let changes = 0;
    const stop = subscribeLocale(() => changes++);
    const remove = registerLocaleCatalog('zh-CN', {});
    setLocale('zh-CN');
    setLocale('zh-cn');
    remove();
    expect(changes).toBe(1);
    stop();
    setLocale('en');
    expect(changes).toBe(1);
  });

  it('switches language and removes a catalog registration', () => {
    const remove = registerLocaleCatalog('zh-CN', { 'app.title': '标题' });
    expect(t('app.title', 'Title')).toBe('Title');
    setLocale('zh-cn');
    expect(t('app.title', 'Title')).toBe('标题');
    remove();
    expect(t('app.title', 'Title')).toBe('Title');
    setLocale('???');
    expect(t('app.title', 'Title')).toBe('Title');
  });

  it('disposes overlapping catalogs by registration, not by string equality', () => {
    setLocale('zh-CN');
    const removeSnapshot = registerLocaleCatalog('zh-CN', { 'app.title': '标题', 'app.stale': '旧' });
    const removeLive = registerLocaleCatalog('zh-CN', { 'app.title': '标题' });
    removeSnapshot();
    expect(t('app.title', 'Title')).toBe('标题');
    expect(t('app.stale', 'Stale')).toBe('Stale');

    const removeOverride = registerLocaleCatalog('zh-CN', { 'app.title': '新标题' });
    expect(t('app.title', 'Title')).toBe('新标题');
    removeOverride();
    expect(t('app.title', 'Title')).toBe('标题');
    removeLive();
    expect(t('app.title', 'Title')).toBe('Title');
  });
});
