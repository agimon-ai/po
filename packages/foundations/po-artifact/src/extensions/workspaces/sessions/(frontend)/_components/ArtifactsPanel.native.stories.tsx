import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { Button, FolderIcon, PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { ArtifactsPanel } from './ArtifactsPanel.native';

const categories = [
  ['plans', 'Plans'],
  ['browser', 'Browser'],
  ['images', 'Generated images'],
  ['boards', 'Infinite canvas'],
  ['stories', 'Stories'],
  ['workflows', 'Workflows'],
  ['checkpoints', 'Compaction'],
] as const;
const fills = categories.map(([id, label], order) => ({
  id,
  pluginId: id,
  order,
  data: {
    version: 1,
    label,
    icon: FolderIcon,
    folders: [id],
    ...(id === 'boards' ? { temporary: true, match: (path: string) => path.endsWith('.canvas.json') } : {}),
    panel: ({ items, Row }) => (
      <>
        {items.map((item) => (
          <Row key={item.path} item={item} label={item.name} />
        ))}
      </>
    ),
  } satisfies ArtifactSourceContribution,
}));
const paths = [
  'plans/launch.md',
  'boards/flow.canvas.json',
  'notes.md',
  'reports/metrics.md',
  'images/hero.png',
  'exports/summary.pdf',
  'retro.md',
];
const item = (path: string, index = 0) => ({
  path,
  name: path.split('/').at(-1) ?? path,
  size: 38,
  modifiedAt: Date.UTC(2026, 9, 22, 9, -index),
});
const receipt = '@space:personal/plans/launch.md';

// These are host fixtures; the list, category menu, selection sheet, and receipt are production components.
bindSessionApiWorkspace(() => 'story-workspace');
bindNativeApiTransport(async (input, init) => {
  const url = new URL(input, 'https://story.invalid');
  const mode = /artifact-list-([^/]+)/u.exec(url.pathname)?.[1];
  if (url.pathname.replace(/\/$/u, '').endsWith('/artifacts')) {
    if (url.searchParams.get('scope') === 'linked') {
      if (mode === 'linked-failed') return Response.json({ error: 'Linked read failed.' }, { status: 503 });
      return Response.json({ items: [item('s_link/notes.md')], linked: [{ id: 's_link', name: 'Linked session' }] });
    }
    if (url.searchParams.get('scope') === 'temporary')
      return Response.json({ items: [item('boards/scratch.canvas.json')] });
    if (mode === 'offline') throw new TypeError('Network request failed');
    if (mode === 'error') return Response.json({ error: 'List failed.' }, { status: 500 });
    const list =
      mode === 'empty'
        ? []
        : mode === 'six'
          ? paths.slice(0, 6)
          : mode === 'long' || mode === 'incomplete'
            ? [...paths, ...Array.from({ length: 30 }, (_, i) => `docs/appendix-${i}.md`)]
            : paths;
    return Response.json({
      items: list.map(item),
      spaces: [{ id: 'personal', label: 'Personal' }],
      ...(mode === 'incomplete' ? { truncated: true } : {}),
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
    return Response.json({ path: 'plans/launch.md', reference: receipt, partial: 'The story keeps its session copy.' });
  if (url.pathname.endsWith('/content')) {
    const range = /^bytes=(\d+)-(\d+)$/u.exec(
      new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get('range') ?? '',
    );
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), 37);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/38`, etag: '"story"', 'content-type': 'text/plain' },
      });
    }
  }
  return Response.json({ error: 'Not available in this story.' }, { status: 503 });
});

function SourceBrowserStory({ mode = 'seven', light = false }: { mode?: string; light?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(light ? 'light' : 'dark');
  const [detail, setDetail] = useState<string>();
  const [saved, setSaved] = useState('');
  const { props } = slotPropsFixture({ sessionId: `artifact-list-${mode}`, slotData: { 'artifacts.source': fills } });
  return (
    <PoNativeProvider
      style={{ flex: 1, height: 844, ...(mode === 'long' || mode === 'incomplete' ? { maxHeight: 844 } : {}) }}
    >
      {detail ? (
        <View>
          <Button onPress={() => setDetail(undefined)}>Back to Artifacts</Button>
          <Text>{detail}</Text>
        </View>
      ) : (
        <ArtifactsPanel
          {...props}
          openTransientTab={(tab) => setDetail(tab.id)}
          openPage={(_page, path) => setDetail(path)}
          nativeSaveFile={async ({ name, size, read, signal }) => {
            await read(0, size, signal ?? new AbortController().signal);
            setSaved(`Saved ${name}`);
          }}
        />
      )}
      {saved ? <Text accessibilityLiveRegion="polite">{saved}</Text> : null}
    </PoNativeProvider>
  );
}

const meta = { title: 'Artifacts/NativeLinked', component: ArtifactsPanel, tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const Playground = { render: () => <SourceBrowserStory /> };
export const Light = { render: () => <SourceBrowserStory light /> };
export const ExactlySix = { render: () => <SourceBrowserStory mode="six" /> };
export const ScrollReturn = { render: () => <SourceBrowserStory mode="long" /> };
export const LinkedFailed = { render: () => <SourceBrowserStory mode="linked-failed" /> };
export const Incomplete = { render: () => <SourceBrowserStory mode="incomplete" /> };
export const IncompleteLight = { render: () => <SourceBrowserStory mode="incomplete" light /> };
export const Empty = { render: () => <SourceBrowserStory mode="empty" /> };
export const OfflineError = { render: () => <SourceBrowserStory mode="offline" /> };
export const ListError = { render: () => <SourceBrowserStory mode="error" /> };
