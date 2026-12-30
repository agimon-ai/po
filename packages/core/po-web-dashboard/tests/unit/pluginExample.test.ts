// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import type { PluginEntry } from '../../src/types/plugins';
import { heroArtwork, pluginArtwork } from '../../src/web/features/plugins/artwork';
import { PluginExample } from '../../src/web/features/plugins/PluginExample';
import { pluginShowcase, templatePreviews } from '../../src/web/features/plugins/showcase';

const base: PluginEntry = {
  id: 'image-gen',
  name: 'Image maker',
  description: 'Create and edit images.',
  category: 'media',
  icon: 'image',
  publisher: 'Po',
  source: 'po',
  install: 'available',
  setup: 'none',
  inPresets: [],
};
const example = (props: Partial<PluginEntry>) =>
  createElement(PluginExample, { plugin: { ...base, ...props }, fallback: 'Verified features' });

it.each(Object.values(pluginShowcase))('renders only the selected local example for $id', (sample) => {
  const markup = renderToStaticMarkup(example({ id: sample.id, baseCatalogPackages: sample.packages }));
  const page = new DOMParser().parseFromString(markup, 'text/html');
  const expected =
    sample.id === 'template'
      ? [templatePreviews.advanced, templatePreviews.desktop, templatePreviews.elegant]
      : [sample.src];
  expect(Array.from(page.images, (img) => img.getAttribute('src'))).toEqual(expected);
  expect(page.images[0]?.getAttribute('src')).toBe(sample.src);
  expect(page.images[0]?.alt).toBe(sample.alt);
  expect(page.querySelector('figcaption')?.textContent).toContain(sample.caption);
  expect(page.querySelector('section')?.textContent).toContain('What you can do');
  expect(page.querySelector('section h3')?.textContent).toBeTruthy();
  if (sample.id === 'image-gen') expect(page.body.textContent).toContain('Requires a ChatGPT sign-in.');
});

it('falls back for older hosts, lookalikes and unrecognized cards', () => {
  for (const props of [
    {},
    { baseCatalogPackages: ['other'] },
    { id: 'constructor', baseCatalogPackages: ['other'] },
    { localPluginId: 'image-gen', baseCatalogPackages: pluginShowcase['image-gen'].packages },
  ])
    expect(renderToStaticMarkup(example(props))).toBe('Verified features');
});

it('shows verified text after an image error without hiding a different card', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(example({ baseCatalogPackages: pluginShowcase['image-gen'].packages })));
    await act(async () => {
      container.querySelector('img')!.dispatchEvent(new Event('error'));
    });
    expect(container.textContent).toBe('Verified features');
    await act(async () =>
      root.render(example({ id: 'calendar', baseCatalogPackages: pluginShowcase.calendar.packages })),
    );
    expect(container.querySelector('img')?.alt).toBe(pluginShowcase.calendar.alt);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(Object.values(pluginShowcase))('resolves only curated artwork for $id', ({ id, packages }) => {
  expect(heroArtwork).toMatch(/\/artwork\/po-feature\.webp$/);
  expect(pluginArtwork({ ...base, id, baseCatalogPackages: [...packages].reverse() })).toContain(
    '/artwork/' + id + '.webp',
  );
});

it('rejects spoofed artwork and examples', () => {
  const { id, packages } = pluginShowcase.task;
  for (const plugin of [
    { ...base, id, source: 'external' as const, baseCatalogPackages: packages },
    { ...base, id, localPluginId: id, baseCatalogPackages: packages },
    { ...base, id: 'constructor', baseCatalogPackages: packages },
    ...[[packages[0]], [...packages, 'extra'], [packages[0], packages[0]]].map((baseCatalogPackages) => ({
      ...base,
      id,
      baseCatalogPackages,
    })),
  ]) {
    expect(pluginArtwork(plugin)).toBeUndefined();
    expect(renderToStaticMarkup(example(plugin))).toBe('Verified features');
  }
});
