import { t } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import { ageLabel, type FileItem } from '@agimon-ai/po-web-components';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { type RenderFile, renderFile } from '../_lib/artifactFiles';

/** `4m ago`, `3h ago`, or the short date as is. */
const agoLabel = (modifiedAt: number, now: number) => {
  const age = ageLabel(modifiedAt, now);
  return /\d[mhd]$/u.test(age) ? t('styleSystem.ui.timeAgo', '{age} ago', { age }) : age;
};

/** Fills `artifacts.source` for po-style-system: one group per story, light and dark side by side. */
export function RendersArtifactSource({ items, Group, Tile, now }: ArtifactSourcePanelProps) {
  const t = useT();
  if (items.length === 0) return null;
  const stories = new Map<string, { item: FileItem; file: RenderFile }[]>();
  for (const item of [...items].sort((a, b) => b.modifiedAt - a.modifiedAt)) {
    const file = renderFile(item.name);
    stories.set(file.story, [...(stories.get(file.story) ?? []), { item, file }]);
  }
  return (
    <div className="flex flex-col gap-5">
      {[...stories].map(([story, renders]) => (
        <Group key={story} title={renders[0]!.file.title} meta={agoLabel(renders[0]!.item.modifiedAt, now)}>
          <div className="grid grid-cols-2 gap-2">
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
          </div>
        </Group>
      ))}
    </div>
  );
}
