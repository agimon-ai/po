import { useT } from '@agimon-ai/po-core/native';
import { ageLabel, type FileItem } from '@agimon-ai/po-native-components';
import { View } from 'react-native';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { imageTitle } from '../_lib/artifactFiles';

/** Fills `artifacts.source` on native for po-image-gen: one group per prompt, variations in a 2-column grid. */
export function ImagesArtifactSourceNative({ items, Group, Tile, now }: ArtifactSourcePanelProps) {
  const t = useT();
  if (items.length === 0) return null;
  const prompts = new Map<string, FileItem[]>();
  for (const item of [...items].sort((a, b) => b.modifiedAt - a.modifiedAt))
    prompts.set(imageTitle(item.name), [...(prompts.get(imageTitle(item.name)) ?? []), item]);
  return (
    <View style={{ gap: 16 }}>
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
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {images.map((item) => (
              <Tile key={item.path} item={item} label={prompt} caption={ageLabel(item.modifiedAt, now)} />
            ))}
          </View>
        </Group>
      ))}
    </View>
  );
}
