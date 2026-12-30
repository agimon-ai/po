import { currentLocale, defineWebPlugin, resetLocaleForTests, t } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installHostWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { applyStoredLocale, reconcileStoredLocale, selectLocale, storedLocale } from '../../src/web/stores/localeStore';

interface FakeStorage extends Storage {
  readonly values: Map<string, string>;
}

function fakeStorage(): FakeStorage {
  const values = new Map<string, string>();
  return {
    values,
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

const zh = { name: 'zh-CN', label: 'Chinese (Simplified)', nativeLabel: '简体中文', messages: { 'a.b': '你好' } };
const originals = Object.fromEntries(
  (['window', 'document', 'navigator'] as const).map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]),
);

function restoreGlobals(): void {
  for (const [name, descriptor] of Object.entries(originals)) {
    if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name];
    else Object.defineProperty(globalThis, name, descriptor);
  }
}

function installBrowser(storage: Storage, languages: readonly string[]): { readonly lang: () => string } {
  const root = { lang: '' };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: root } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages, language: languages[0] } });
  return { lang: () => root.lang };
}

describe('locale store', () => {
  beforeEach(restoreGlobals);
  afterEach(() => {
    restoreGlobals();
    resetWebPlugins();
    resetLocaleForTests();
  });

  it('remembers a pick, paints it from the snapshot before plugins load, and forgets a removed pack', () => {
    installHostWebPlugins([defineWebPlugin({ id: 'zh', host: { locales: [zh] } })]);
    const storage = fakeStorage();
    const page = installBrowser(storage, ['en-AU']);
    selectLocale('zh-CN');
    expect(storedLocale()).toBe('zh-CN');
    expect(page.lang()).toBe('zh-CN');

    // A new page load: no plugins yet, so the snapshot supplies the first paint.
    resetWebPlugins();
    resetLocaleForTests();
    applyStoredLocale();
    expect(currentLocale()).toBe('zh-CN');
    expect(t('a.b', 'Hello')).toBe('你好');

    // Replacing the snapshot with the live pack must keep identical messages and drop snapshot-only messages.
    installHostWebPlugins([defineWebPlugin({ id: 'zh', host: { locales: [zh] } })]);
    reconcileStoredLocale();
    expect(currentLocale()).toBe('zh-CN');
    expect(t('a.b', 'Hello')).toBe('你好');

    // If the pack is uninstalled, the pick is forgotten and English returns.
    resetWebPlugins();
    reconcileStoredLocale();
    expect(currentLocale()).toBe('en');
    expect(t('a.b', 'Hello')).toBe('Hello');
    expect(storage.values.size).toBe(0);
  });

  it('follows the browser language until the person picks, and keeps an explicit English pick', () => {
    installHostWebPlugins([defineWebPlugin({ id: 'zh', host: { locales: [zh] } })]);
    installBrowser(fakeStorage(), ['zh-Hans-CN', 'en']);
    reconcileStoredLocale();
    expect(currentLocale()).toBe('zh-CN');

    selectLocale('en');
    reconcileStoredLocale();
    expect(currentLocale()).toBe('en');

    selectLocale(null);
    expect(storedLocale()).toBeUndefined();
    expect(currentLocale()).toBe('zh-CN');
  });

  it('applies English when storage is unavailable', () => {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { lang: '' } } });
    applyStoredLocale();
    expect(currentLocale()).toBe('en');
  });
});
