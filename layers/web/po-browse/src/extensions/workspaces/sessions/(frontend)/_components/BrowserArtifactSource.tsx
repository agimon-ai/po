import { useLocale, useT } from '@agimon-ai/po-core/web';
import { DownloadIcon, type FileItem } from '@agimon-ai/po-web-components';

import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { screenshotFile } from '../_lib/artifactFiles';

/** Fills `artifacts.source` for po-browse: screenshots, then each form review, recordings, then downloads. */
export function BrowserArtifactSource({ items, Group, Tile, Row }: ArtifactSourcePanelProps) {
  const t = useT();
  const locale = useLocale();
  if (items.length === 0) return null;
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
  const clock = (item: FileItem) => time.format(item.modifiedAt);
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
    <div className="flex flex-col gap-5">
      {screenshots.length > 0 ? (
        <Group
          title={t('browse.ui.screenshots', 'Screenshots')}
          meta={
            screenshots.length === 1
              ? t('browse.ui.screenshotCountOne', '{count} screenshot', { count: 1 })
              : t('browse.ui.screenshotCount', '{count} screenshots', { count: screenshots.length })
          }
        >
          <div className="grid grid-cols-2 gap-2">
            {screenshots.map(({ item, label }) => (
              <Tile key={item.path} item={item} label={label} caption={clock(item)} />
            ))}
          </div>
        </Group>
      ) : null}
      {[...reviews].map(([review, captures]) => (
        <Group key={review} title={t('browse.ui.formReview', 'Form review')} meta={clock(captures[0]!.item)}>
          <div className="grid grid-cols-2 gap-2">
            {captures.map(({ item, caption }) => (
              <Tile key={item.path} item={item} label={t('browse.ui.formReview', 'Form review')} caption={caption} />
            ))}
          </div>
        </Group>
      ))}
      {recordings.length > 0 ? (
        <Group title={t('browse.ui.recordings', 'Recordings')}>
          <div className="flex flex-col">
            {recordings.map((item) => (
              <Row key={item.path} item={item} label={t('browse.ui.recording', 'Recording')} />
            ))}
          </div>
        </Group>
      ) : null}
      {downloads.length > 0 ? (
        <Group title={t('browse.ui.downloads', 'Downloads')}>
          <div className="flex flex-col">
            {downloads.map((item) => (
              <Row key={item.path} icon={DownloadIcon} item={item} label={item.name} />
            ))}
          </div>
        </Group>
      ) : null}
    </div>
  );
}
