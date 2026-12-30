import {
  defineWebPlugin,
  HOST_SLOTS,
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
} from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';

import { BackdropSettings } from '../../src/web/features/settings/BackdropSettings';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { templateStore } from '../../src/web/stores/templateStore';

function render(backdrop?: string, isSignedInWorkerOrigin = false): string {
  resetWebPlugins();
  installWebPlugins([
    defineWebPlugin({
      id: 'backdrop-bamboo',
      fills: [{ slot: HOST_SLOTS.backdrop, id: 'bamboo', data: { label: 'Po bamboo' }, component: () => null }],
    }),
    defineWebPlugin({ id: 'acme', fills: [{ slot: HOST_SLOTS.backdrop, id: 'stars', component: () => null }] }),
  ]);
  const values = backdrop === undefined ? {} : { 'web.backdrop': { value: backdrop, origin: 'host', scope: 'both' } };
  templateStore.setState(() => ({
    host: { config: { repoRoot: '', values, hashes: {} }, loading: false, saving: false } as never,
  }));
  return renderToStaticMarkup(createElement(BackdropSettings, { isSignedInWorkerOrigin }));
}

const selected = (markup: string): string[] =>
  [...markup.matchAll(/data-testid="backdrop-([^"]+)"[^>]*data-selected="true"/g)].map((match) => match[1]!);

afterEach(() => {
  resetWebPlugins();
  templateStore.setState(() => ({}));
  resetLocaleForTests();
});

it('translates the built-in backdrop, leaving contributed ids unchanged', () => {
  registerLocaleCatalog('zh-CN', {
    'webDashboard.settings.backdrop.bamboo': '竹林中的 Po',
    'webDashboard.settings.backdrop.bambooDetail': '绢本水墨。',
  });
  setLocale('zh-CN');
  const markup = render();
  expect(markup).toContain('竹林中的 Po');
  expect(markup).toContain('绢本水墨。');
  expect(markup).toContain('>acme/stars<');
  expect(selected(markup)).toEqual(['backdrop-bamboo/bamboo']);
});

it('ticks the bamboo by default, a plugin backdrop or Plain when chosen, and warns about a missing one', () => {
  expect(selected(render())).toEqual(['backdrop-bamboo/bamboo']);
  expect(selected(render('acme/stars'))).toEqual(['acme/stars']);
  expect(selected(render('none'))).toEqual(['none']);
  const missing = render('gone/away');
  expect(selected(missing)).toEqual(['backdrop-bamboo/bamboo']);
  expect(missing).toContain('is not installed here');
  // A fill without data falls back to its id as its name.
  expect(missing).toContain('>acme/stars<');
});

it('never shows config file paths, and names the host scope', () => {
  expect(render()).not.toContain('~/.po/config.yaml');
  expect(render()).not.toContain('web.backdrop');
  expect(render()).toContain('· Host');
  const cloud = render(undefined, true);
  expect(cloud).not.toContain('~/.po/config.yaml');
  expect(cloud).not.toContain('saved to your Po config');
  expect(cloud).toContain('Applies straight away.');
});
