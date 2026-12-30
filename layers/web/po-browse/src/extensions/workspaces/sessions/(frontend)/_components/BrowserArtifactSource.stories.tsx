import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed. Group, Tile and Row stand in for the
 * ones Artifacts passes, so the section reads as it does inside the face.
 */
import { EmptyState, FileIcon, LoadingState, type FileItem } from '@agimon-ai/po-web-components';
import { useEffect, type ReactNode } from 'react';

import type {
  ArtifactSourceGroupProps,
  ArtifactSourcePanelProps,
  ArtifactSourceRowProps,
  ArtifactSourceTileProps,
} from '../../../../../types/artifactSource';
import { BrowserArtifactSource } from './BrowserArtifactSource';

const meta = {
  title: 'Browser/BrowserArtifactSource',
  component: BrowserArtifactSource,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

const NOW = new Date(2026, 4, 12, 9, 30).getTime();
const REVIEW = '0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f';

const file = (path: string, minutesAgo: number): FileItem => ({
  path,
  name: path.split('/').at(-1)!,
  size: 48_000,
  modifiedAt: NOW - minutesAgo * 60_000,
});

const SCREENSHOTS = [
  file('screenshots/snapshot-20260512-092800-000-example-com.png', 2),
  file('screenshots/checkout-page.png', 6),
  file('screenshots/snapshot-20260512-091500-000-docs-po-dev.png', 15),
];
const EVERYTHING = [
  ...SCREENSHOTS,
  file(`screenshots/form-review-${REVIEW}-visible-area.jpeg`, 20),
  file(`screenshots/form-review-${REVIEW}-full-page.jpeg`, 20),
  file('screenshots/recording-1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9.webm', 25),
  file('downloads/invoice-may.pdf', 30),
];

function Group({ title, meta: groupMeta, children }: ArtifactSourceGroupProps) {
  return (
    <section className="flex flex-col gap-2">
      <header className="flex items-baseline justify-between text-sm">
        <span className="font-medium text-po-text">{title}</span>
        {groupMeta ? <span className="text-xs text-po-dim">{groupMeta}</span> : null}
      </header>
      {children}
    </section>
  );
}

function Tile({ label, caption }: ArtifactSourceTileProps) {
  return (
    <figure className="flex flex-col gap-1">
      <div role="img" aria-label={label} className="aspect-video rounded-md border border-po-border bg-po-surface" />
      <figcaption className="truncate text-xs text-po-dim">
        {label} · {caption}
      </figcaption>
    </figure>
  );
}

function Row({ label, icon }: ArtifactSourceRowProps) {
  const Icon = icon === null ? undefined : (icon ?? FileIcon);
  return (
    <div className="flex items-center gap-2 py-1.5 text-sm text-po-text">
      {Icon ? <Icon className="size-4 text-po-dim" aria-hidden /> : null}
      <span className="truncate">{label}</span>
    </div>
  );
}

const panel = (items: readonly FileItem[]): ArtifactSourcePanelProps => ({
  sessionId: 'story',
  items,
  now: NOW,
  query: '',
  Group,
  Tile,
  Row,
});

function Surface({ children }: { children: ReactNode }) {
  useEffect(() => {
    applyTheme(builtinTheme('po-one-light')!, document.documentElement);
  }, []);
  return <div className="flex w-[360px] flex-col bg-po-bg p-4">{children}</div>;
}

export const Default = {
  render: () => (
    <Surface>
      <BrowserArtifactSource {...panel(SCREENSHOTS)} />
    </Surface>
  ),
};

export const ScreenshotsAndDownloads = {
  render: () => (
    <Surface>
      <BrowserArtifactSource {...panel(EVERYTHING)} />
    </Surface>
  ),
};

/** The panel draws nothing and the host shows its empty text. */
export const Empty = {
  render: () => (
    <Surface>
      <BrowserArtifactSource {...panel([])} />
      <EmptyState title="No browser files yet" description="Snapshots and downloads from this session show here." />
    </Surface>
  ),
};

/** Artifacts owns loading; the panel mounts once files arrive. */
export const Loading = {
  render: () => (
    <Surface>
      <LoadingState label="Loading artifacts" rows={3} />
    </Surface>
  ),
};
