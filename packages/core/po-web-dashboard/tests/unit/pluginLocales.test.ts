import { defineWebPlugin, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it } from 'vitest';

import {
  allPluginLocales,
  installHostWebPlugins,
  installWebPlugins,
  resetWebPlugins,
  webPluginDiagnostics,
} from '../../src/web/lib/pluginRegistry';

const zh = { name: 'zh-cn', label: 'Chinese (Simplified)', nativeLabel: '简体中文', messages: { 'a.b': '你好' } };

afterEach(() => {
  resetWebPlugins();
  resetLocaleForTests();
});

describe('plugin locales', () => {
  it('installs a host language pack into the translation store and drops it on reset', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'zh',
        host: { locales: [zh, { ...zh, name: 'not a tag' }, { ...zh, name: 'fr', messages: { x: 1 } as never }] },
      }),
    ]);
    expect(allPluginLocales().map(({ locale }) => locale.name)).toEqual(['zh-CN']);
    expect(webPluginDiagnostics().filter((diagnostic) => diagnostic.kind === 'rejected-locale')).toHaveLength(2);
    setLocale('zh-CN');
    expect(t('a.b', 'Hello')).toBe('你好');
    resetWebPlugins();
    expect(t('a.b', 'Hello')).toBe('Hello');
  });

  it('uses composition messages for admitted packs without merging legacy messages', () => {
    const pack = defineWebPlugin({ id: 'zh', host: { locales: [zh] } });
    const catalogs = { 'zh-CN': { 'a.c': '再见' }, vi: { 'a.c': 'Tạm biệt' } };
    installHostWebPlugins([pack], catalogs);
    setLocale('zh-CN');
    expect(allPluginLocales().map(({ locale }) => locale.name)).toEqual(['zh-CN']);
    expect(t('a.b', 'Hello')).toBe('Hello');
    expect(t('a.c', 'Goodbye')).toBe('再见');
    installHostWebPlugins([pack], {});
    expect(t('a.b', 'Hello')).toBe('Hello');
    expect(t('a.c', 'Goodbye')).toBe('Goodbye');
    installHostWebPlugins([pack]);
    expect(t('a.b', 'Hello')).toBe('你好');
  });
});
