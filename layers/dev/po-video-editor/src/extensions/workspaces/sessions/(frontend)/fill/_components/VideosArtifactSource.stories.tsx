import type { FileItem } from '@agimon-ai/po-web-components';

import type { ArtifactSourceRowProps } from '../../../../../../types/artifactSource';
import { VideosArtifactPanel } from './VideosArtifactSource';

const meta = {
  title: 'VideoEditor/VideosArtifactSource',
  component: VideosArtifactPanel,
  tags: ['style-system'],
};
export default meta;

const file = (path: string, size: number): FileItem => ({
  path,
  name: path.split('/').at(-1) ?? path,
  size,
  modifiedAt: 0,
});

// Stands in for the Artifacts host row, which draws the New mark, age and actions menu.
function Row({ label, icon: Icon }: ArtifactSourceRowProps) {
  return (
    <div className="flex h-11 items-center gap-3 rounded-md px-3">
      {Icon ? <Icon className="size-4 shrink-0 text-po-dim" aria-hidden /> : null}
      <span className="min-w-0 flex-1 truncate text-base text-po-hi">{label}</span>
    </div>
  );
}

export const Videos = {
  render: () => (
    <div className="w-[320px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        onOpenNewVideo={() => undefined}
        items={[
          file('videos/launch/launch.hyperframes.html', 12_000),
          file('videos/launch/renders/launch_2026-12-06_14-32-05.mp4', 18 * 1024 * 1024),
          file('videos/launch/renders/launch_2026-12-06_11-05-40.mp4', 17 * 1024 * 1024),
          file('videos/teaser/teaser.hyperframes.html', 8_000),
        ]}
      />
    </div>
  ),
};

export const GroupedProjects = {
  render: () => (
    <div className="w-[320px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        onOpenNewVideo={() => undefined}
        items={[
          file('videos/launch/launch.hyperframes.html', 12_000),
          file('videos/launch/renders/launch_2026-12-06_14-32-05.mp4', 18 * 1024 * 1024),
          file('stray.hyperframes.html', 4_000),
        ]}
        repositoryStatus="ready"
        repositoryBounded
        repositoryItems={[{ path: 'marketing/promo/promo.hyperframes.html', name: 'promo.hyperframes.html' }]}
      />
    </div>
  ),
};

export const NewVideoEmpty = {
  render: () => (
    <div className="w-[320px] bg-po-panel p-2">
      <VideosArtifactPanel sessionId="s1" now={0} query="" Row={Row} items={[]} onOpenNewVideo={() => undefined} />
    </div>
  ),
};

export const NewVideoDialogOpen = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{ open: true, title: 'Launch Teaser', state: { status: 'idle' } }}
      />
    </div>
  ),
};

export const NewVideoCreating = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{ open: true, title: 'Launch Teaser', state: { status: 'creating' } }}
      />
    </div>
  ),
};

export const NewVideoCollision = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{
          open: true,
          title: 'Launch Teaser',
          state: { status: 'error', code: 'project_exists', message: 'Project videos/launch-teaser/ already exists.' },
        }}
      />
    </div>
  ),
};

export const NewVideoScaffoldDisabled = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{
          open: true,
          title: 'Launch Teaser',
          state: {
            status: 'error',
            code: 'scaffold_disabled',
            message: 'The video-editor template set is turned off or unavailable.',
          },
        }}
      />
    </div>
  ),
};

export const NewVideoIncomplete = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{
          open: true,
          title: 'Launch Teaser',
          state: {
            status: 'error',
            code: 'project_incomplete',
            message: 'Project creation was interrupted and may be incomplete.',
          },
        }}
      />
    </div>
  ),
};

export const NewVideoLostResponse = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{
          open: true,
          title: 'Launch Teaser',
          state: { status: 'lost_response', slug: 'launch-teaser' },
          onRefreshVideos: () => undefined,
        }}
      />
    </div>
  ),
};

export const NewVideoNoOpener = {
  render: () => (
    <div className="h-[420px] w-[440px] bg-po-panel p-2">
      <VideosArtifactPanel
        sessionId="s1"
        now={0}
        query=""
        Row={Row}
        items={[]}
        newDialog={{
          open: true,
          title: 'Launch Teaser',
          state: {
            status: 'created_no_opener',
            path: 'artifact:videos/launch-teaser/launch-teaser.hyperframes.html',
            folder: 'videos/launch-teaser',
          },
        }}
      />
    </div>
  ),
};

export const SearchEmpty = {
  render: () => (
    <div className="w-[320px] bg-po-panel p-2">
      <VideosArtifactPanel sessionId="s1" now={0} query="nonexistent" Row={Row} items={[]} />
    </div>
  ),
};

export const RepositoryLoading = {
  render: () => (
    <div className="w-[320px] bg-po-panel p-2">
      <VideosArtifactPanel sessionId="s1" now={0} query="" Row={Row} items={[]} repositoryStatus="loading" />
    </div>
  ),
};

export const RepositoryUnavailable = {
  render: () => (
    <div className="w-[320px] bg-po-panel p-2">
      <VideosArtifactPanel sessionId="s1" now={0} query="" Row={Row} items={[]} repositoryStatus="unavailable" />
    </div>
  ),
};
