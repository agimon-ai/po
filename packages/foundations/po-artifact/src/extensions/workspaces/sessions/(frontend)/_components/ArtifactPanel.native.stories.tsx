import { bindNativeByteCodec } from '@agimon-ai/po-core/native';
import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';
import { Text } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { artifactMoveNotice } from '../_lib/artifactsStore.native';
import { ArtifactPanel } from './ArtifactPanel.native';

const markdown = '# Release brief\n\nSummary of the native artifact rollout.\n\n![Architecture diagram](diagram.png)';
const image = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="80"><rect width="250" height="80" fill="steelblue"/><text x="20" y="45" fill="white">Architecture diagram</text></svg>',
);
const videoSize = 7 * 1024 * 1024;
const modifiedAt = Date.UTC(2026, 9, 22, 8, 45);

// Story previews run in an isolated document without the app shell.
bindNativeByteCodec({
  encode: (bytes) => btoa(String.fromCharCode(...bytes)),
  decode: (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0)),
});
bindSessionApiWorkspace(() => 'story-workspace');
bindNativeApiTransport(async (input, init) => {
  const url = new URL(input, 'https://story.invalid');
  const path = url.searchParams.get('path') ?? '';
  const video = path.endsWith('.mp4');
  const picture = path.endsWith('.svg') || path.endsWith('diagram.png');
  const mimeType = video ? 'video/mp4' : picture ? 'image/svg+xml' : 'text/markdown';
  if (url.pathname.replace(/\/$/u, '').endsWith('/artifacts')) {
    return Response.json({
      items: [{ path: 'docs/release-brief.md', name: 'release-brief.md', size: markdown.length, modifiedAt }],
      spaces: [{ id: 'personal', label: 'Personal' }],
    });
  }
  if (url.pathname.endsWith('/actions')) return Response.json({ share: true });
  if (url.pathname.endsWith('/share'))
    return Response.json({
      url: 'https://story.invalid/share/launch',
      expiresAt: Date.now() + 3600000,
      maxDownloads: 3,
    });
  if (url.pathname.endsWith('/move'))
    return Response.json({
      path: 'docs/release-brief.md',
      reference: '@space:personal/docs/release-brief.md',
      partial: 'The story keeps its preview open.',
    });
  if (url.pathname.endsWith('/preview')) {
    if (path.includes('offline')) throw new Error('Network request failed');
    if (path.includes('denied')) return Response.json({ error: 'Denied' }, { status: 403 });
    if (path.includes('missing')) return Response.json({ error: 'Missing' }, { status: 404 });
    if (path === 'docs') return Response.json({ error: 'This is a folder.', code: 'folder' }, { status: 404 });
    return Response.json({ path, mimeType, content: video ? '' : markdown });
  }
  if (url.pathname.endsWith('/content')) {
    const bytes = picture ? image : new TextEncoder().encode(markdown);
    const size = video ? videoSize : bytes.length;
    const range = /^bytes=(\d+)-(\d+)$/u.exec(
      new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get('range') ?? '',
    );
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), size - 1);
      const body = video ? new Uint8Array(end - start + 1) : bytes.slice(start, end + 1);
      return new Response(body, {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${size}`, etag: '"story"', 'content-type': mimeType },
      });
    }
  }
  return Response.json({ error: 'Not available in this story.' }, { status: 503 });
});

const receiptSession = 'artifact-detail-receipt';
artifactMoveNotice.update(receiptSession, () => ({
  path: 'docs/release-brief.md',
  space: 'Personal',
  reference: '@space:personal/docs/release-brief.md',
  partial: false,
}));

function ArtifactDetailStory({
  path = 'docs/release-brief.md',
  light = false,
  temporary = false,
  receipt = false,
}: {
  path?: string;
  light?: boolean;
  temporary?: boolean;
  receipt?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(light ? 'light' : 'dark');
  const [current, setCurrent] = useState(path);
  const [status, setStatus] = useState('');
  const sessionId = receipt ? receiptSession : `artifact-detail-${path}`;
  return (
    <PoNativeProvider style={{ flex: 1, minHeight: 844 }}>
      <ArtifactPanel
        {...slotPropsFixture({ sessionId }).props}
        key={current}
        path={current}
        scope={temporary ? 'temporary' : 'artifacts'}
        item={current.endsWith('.mp4') ? { path: current, name: 'demo.mp4', modifiedAt, size: videoSize } : undefined}
        onOpenPath={setCurrent}
        openPage={(_page, item) => setStatus(`Opened ${item}`)}
        nativeSaveFile={async ({ name, size, signal, read }) => {
          for (let offset = 0; offset < size; offset += 1024 * 1024) {
            await read(offset, Math.min(1024 * 1024, size - offset), signal ?? new AbortController().signal);
          }
          setStatus(`Read ${size} bytes for ${name}`);
        }}
      />
      {status ? <Text accessibilityLiveRegion="polite">{status}</Text> : null}
    </PoNativeProvider>
  );
}

const meta = { title: 'Artifacts/NativeDetail', component: ArtifactPanel, tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const MarkdownWithImage = { render: () => <ArtifactDetailStory /> };
export const MarkdownLight = { render: () => <ArtifactDetailStory light /> };
export const OversizedMediaSave = { render: () => <ArtifactDetailStory path="recordings/demo.mp4" /> };
export const TemporaryReadOnly = { render: () => <ArtifactDetailStory path="scratch/notes.md" temporary /> };
export const MovedReceipt = { render: () => <ArtifactDetailStory receipt /> };
export const Folder = { render: () => <ArtifactDetailStory path="docs" /> };
export const Missing = { render: () => <ArtifactDetailStory path="missing.md" /> };
export const Denied = { render: () => <ArtifactDetailStory path="denied.md" /> };
export const Offline = { render: () => <ArtifactDetailStory path="offline.md" /> };
