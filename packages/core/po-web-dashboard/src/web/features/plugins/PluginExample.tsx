import { useT } from '@agimon-ai/po-core/web';
import { type ReactNode, useState } from 'react';

import type { PluginEntry } from '../../../types/plugins';
import { matchesShowcase } from '../../lib/catalogEntries';
import { pluginShowcase, templatePreviews } from './showcase';
import { showcaseCopy } from './showcase/copy';

export function PluginExample({ plugin, fallback }: { plugin: PluginEntry; fallback: ReactNode }) {
  const t = useT();
  const [failed, setFailed] = useState<string>();
  const sample = Object.values(pluginShowcase).find((item) => matchesShowcase(plugin, item));
  if (!sample || failed === sample.id) return fallback;
  const copy = showcaseCopy(sample.id, t);
  const examples = [{ src: sample.src, alt: copy.alt, caption: copy.caption }];
  if (sample.id === 'template') {
    const desktop = t('templateDesktop.layout.label', 'Desktop');
    const elegant = t('templateElegant.layout.label', 'Elegant');
    examples.push(
      { src: templatePreviews.desktop, alt: '', caption: desktop },
      { src: templatePreviews.elegant, alt: '', caption: elegant },
    );
  }
  return (
    <>
      {examples.map(({ src, alt, caption }) => (
        <figure key={src}>
          <img
            loading="lazy"
            decoding="async"
            className="max-h-72 w-full rounded-lg bg-po-deep object-contain"
            alt={alt}
            src={src}
            onError={() => setFailed(sample.id)}
          />
          <figcaption className="mt-2 text-sm text-po-dim">{caption}</figcaption>
        </figure>
      ))}
      <section>
        <h2 className="sr-only">{t('webDashboard.plugins.showcase.capabilities', 'What you can do')}</h2>
        <h3 className="sr-only">{copy.title}</h3>
        <p>
          {copy.detail} {plugin.requirements?.length ? plugin.requirements.join(' ') : copy.note}
        </p>
      </section>
    </>
  );
}
