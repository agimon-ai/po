import { useT } from '@agimon-ai/po-core/native';
import { ageLabel, type FileItem } from '@agimon-ai/po-native-components';
import { View } from 'react-native';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { type RenderFile, renderFile } from '../_lib/artifactFiles';

/** Fills `artifacts.source` on native for po-style-system: one group per story, light and dark side by side. */
export function RendersArtifactSourceNative({ items, Group, Tile, now }: ArtifactSourcePanelProps) {
  const t = useT();
  if (items.length === 0) return null;
  const stories = new Map<string, { item: FileItem; file: RenderFile }[]>();
  for (const item of [...items].sort((a, b) => b.modifiedAt - a.modifiedAt)) {
    const file = renderFile(item.name);
    stories.set(file.story, [...(stories.get(file.story) ?? []), { item, file }]);
  }
  return (
    <View style={{ gap: 16 }}>
      {[...stories].map(([story, renders]) => (
        <Group key={story} title={renders[0]!.file.title} meta={ageLabel(renders[0]!.item.modifiedAt, now)}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {[...renders]
              .sort((a, b) => Number(a.file.dark) - Number(b.file.dark))
              .map(({ item, file }) => (
                <Tile
                  key={item.path}
                  item={item}
                  label={file.title}
                  caption={
                    file.dark
                      ? t('styleSystem.ui.darkTheme', 'Dark theme')
                      : t('styleSystem.ui.lightTheme', 'Light theme')
                  }
                />
              ))}
          </View>
        </Group>
      ))}
    </View>
  );
}
