import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import { MAX_PLAYABLE_BYTES } from '../_lib/videoFailure';
import { VideoProjectPanelViewNative, type VideoProjectPanelViewNativeProps } from './VideoProjectPanel.native';

const PATH = 'artifact:videos/launch/launch.hyperframes.html';

function Harness(props: Partial<VideoProjectPanelViewNativeProps> & { scheme?: 'light' | 'dark' }) {
  const { scheme = 'dark', ...rest } = props;
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <VideoProjectPanelViewNative
        compositionPath={PATH}
        job={null}
        sourceSha256={'a'.repeat(64)}
        assets={[
          {
            name: 'hero.png',
            href: 'assets/hero.png',
            path: 'artifact:videos/launch/assets/hero.png',
            kind: 'image',
            size: 120_000,
            updatedAt: '2026-12-06T00:00:00Z',
          },
        ]}
        renders={[]}
        onRefresh={() => undefined}
        onStartRender={() => undefined}
        onCancelRender={() => undefined}
        onCheckRender={() => undefined}
        onOpenRender={() => undefined}
        onOpenAddArtifact={() => undefined}
        {...rest}
      />
    </PoNativeProvider>
  );
}

export default {
  title: 'VideoEditor/Native/VideoProjectPanel',
  component: Harness,
};

export const NoRenderYet = () => <Harness />;
export const ActiveRender = () => (
  <Harness
    elapsedSeconds={18}
    job={{ jobId: 'j1', path: PATH, status: 'rendering', startedAt: '2026-12-06T00:00:00Z' }}
  />
);
export const Cancelling = () => (
  <Harness job={{ jobId: 'j1', path: PATH, status: 'cancelling', startedAt: '2026-12-06T00:00:00Z' }} />
);
export const RenderCancelled = () => (
  <Harness job={{ jobId: 'j1', path: PATH, status: 'cancelled', startedAt: '2026-12-06T00:00:00Z' }} />
);
export const RenderCancelUnconfirmed = () => (
  <Harness job={{ jobId: 'j1', path: PATH, status: 'cancel_requested', startedAt: '2026-12-06T00:00:00Z' }} />
);
export const RenderFailed = () => (
  <Harness
    job={{
      jobId: 'j1',
      path: PATH,
      status: 'failed',
      startedAt: '2026-12-06T00:00:00Z',
      error: { error: 'ffmpeg exited with code 1', code: 'render_failed' },
    }}
  />
);
export const RenderLargeVideosRow = () => (
  <Harness
    job={{
      jobId: 'j1',
      path: PATH,
      status: 'complete',
      startedAt: '2026-12-06T00:00:00Z',
      sourceSha256: 'a'.repeat(64),
      result: {
        path: 'artifact:videos/launch/renders/master.mp4',
        jobId: 'j1',
        fps: 30,
        seconds: 12,
        bytes: MAX_PLAYABLE_BYTES + 1024,
        audioLoweredDb: null,
      },
    }}
  />
);
export const RenderLargeRepoPath = () => (
  <Harness
    job={{
      jobId: 'j1',
      path: 'videos/launch/launch.hyperframes.html',
      status: 'complete',
      startedAt: '2026-12-06T00:00:00Z',
      sourceSha256: 'a'.repeat(64),
      result: {
        path: 'videos/launch/renders/master.mp4',
        jobId: 'j1',
        fps: 30,
        seconds: 12,
        bytes: MAX_PLAYABLE_BYTES + 1024,
        audioLoweredDb: null,
      },
    }}
  />
);
export const HostUnreachable502 = () => <Harness hostUnreachable hostErrorOperation="render" />;
export const ImportConflict = () => (
  <Harness
    importFlow={{ step: 'conflict', source: 'artifact:hero.png', targetName: 'hero.png', suggestedName: 'hero-2.png' }}
  />
);
