import { useT } from '@agimon-ai/po-core/native';
import { ageLabel, DownloadIcon, type FileItem } from '@agimon-ai/po-native-components';
import { View } from 'react-native';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { screenshotFile } from '../_lib/artifactFiles';

/** Fills `artifacts.source` on native for po-browse: screenshots, form reviews, recordings, downloads. */
export function BrowserArtifactSourceNative({ items, Group, Tile, Row, now }: ArtifactSourcePanelProps) {
  const t = useT();
  if (items.length === 0) return null;
  const newest = [...items].sort((a, b) => b.modifiedAt - a.modifiedAt);
  const screenshots: { item: FileItem; label: string }[] = [];
  const reviews = new Map<string, { item: FileItem; caption: string }[]>();
  const recordings: FileItem[] = [];
  for (const item of newest) {
    if (!item.path.startsWith('screenshots/')) continue;
    const file = screenshotFile(item.name, t);
    if (file.kind === 'screenshot') screenshots.push({ item, label: file.label });
    else if (file.kind === 'recording') recordings.push(item);
    else reviews.set(file.review, [...(reviews.get(file.review) ?? []), { item, caption: file.caption }]);
  }
  const downloads = newest.filter((item) => item.path.startsWith('downloads/'));
  return (
    <View style={{ gap: 16 }}>
      {screenshots.length > 0 ? (
        <Group
          title={t('browse.ui.screenshots', 'Screenshots')}
          meta={
            screenshots.length === 1
              ? t('browse.ui.screenshotCountOne', '{count} screenshot', { count: 1 })
              : t('browse.ui.screenshotCount', '{count} screenshots', { count: screenshots.length })
          }
        >
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {screenshots.map(({ item, label }) => (
              <Tile key={item.path} item={item} label={label} caption={ageLabel(item.modifiedAt, now)} />
            ))}
          </View>
        </Group>
      ) : null}
      {[...reviews].map(([review, captures]) => (
        <Group
          key={review}
          title={t('browse.ui.formReview', 'Form review')}
          meta={ageLabel(captures[0]!.item.modifiedAt, now)}
        >
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {captures.map(({ item, caption }) => (
              <Tile key={item.path} item={item} label={t('browse.ui.formReview', 'Form review')} caption={caption} />
            ))}
          </View>
        </Group>
      ))}
      {recordings.length > 0 ? (
        <Group title={t('browse.ui.recordings', 'Recordings')}>
          <View style={{ gap: 6 }}>
            {recordings.map((item) => (
              <Row key={item.path} item={item} label={t('browse.ui.recording', 'Recording')} />
            ))}
          </View>
        </Group>
      ) : null}
      {downloads.length > 0 ? (
        <Group title={t('browse.ui.downloads', 'Downloads')}>
          <View style={{ gap: 6 }}>
            {downloads.map((item) => (
              <Row key={item.path} icon={DownloadIcon} item={item} label={item.name} />
            ))}
          </View>
        </Group>
      ) : null}
    </View>
  );
}
