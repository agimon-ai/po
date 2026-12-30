import { useT, useLocale } from '@agimon-ai/po-core/web';
import { type FileItem } from '@agimon-ai/po-web-components';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { imageTitle } from '../_lib/artifactFiles';

/** Fills `artifacts.source` for po-image-gen: one group per prompt, its variations side by side. */
export function ImagesArtifactSource({ items, Group, Tile, now }: ArtifactSourcePanelProps) {
  const t = useT();
  const locale = useLocale();
  const agoLabel = (modifiedAt: number) => {
    const minutes = Math.max(0, Math.floor((now - modifiedAt) / 60000));
    const relative = new Intl.RelativeTimeFormat(locale);
    return minutes < 60
      ? relative.format(-minutes, 'minute')
      : minutes < 1440
        ? relative.format(-Math.floor(minutes / 60), 'hour')
        : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(modifiedAt);
  };
  if (items.length === 0) return null;
  const prompts = new Map<string, FileItem[]>();
  for (const item of [...items].sort((a, b) => b.modifiedAt - a.modifiedAt))
    prompts.set(imageTitle(item.name), [...(prompts.get(imageTitle(item.name)) ?? []), item]);
  return (
    <div className="flex flex-col gap-5">
      {[...prompts].map(([prompt, images]) => (
        <Group
          key={prompt}
          title={prompt}
          meta={
            images.length === 1
              ? t('imageGen.count.one', '{count} image', { count: images.length })
              : t('imageGen.count.many', '{count} images', { count: images.length })
          }
        >
          <div className="grid grid-cols-2 gap-2">
            {images.map((item) => (
              <Tile key={item.path} item={item} label={prompt} caption={agoLabel(item.modifiedAt)} />
            ))}
          </div>
        </Group>
      ))}
    </div>
  );
}
