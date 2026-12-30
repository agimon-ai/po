import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { useState } from 'react';

import { ActivityGallery } from './ActivityGallery';
import { RENDER_IMAGES } from './renderImageFixtures';
import { RenderImagesGrid } from './RenderImagesView';
const renders = [
  ['Invite members', '2 findings'],
  ['Role picker', 'Reviewing'],
  ['Workspace list', 'Advisory pass'],
  ['Profile menu', 'Incomplete'],
  ['Add account', 'Uncertain'],
  ['Access request', 'Unavailable'],
  ['Remove member', 'Stale'],
] as const;
function Gallery({
  dark = false,
  state = 'ready',
}: {
  dark?: boolean;
  state?: 'ready' | 'empty' | 'error' | 'loading';
}) {
  const [active, select] = useState(0);
  const preview = RENDER_IMAGES[dark ? 1 : 0]!;
  const [frameId, setFrame] = useState('Focus');
  const gallery = (
    <ActivityGallery
      rows={renders.map(([name, status]) => ({
        id: name,
        name,
        status,
        scheme: dark ? 'Dark' : 'Light',
        subsystem: 'Members',
        src: preview.src,
        frames: ['Focus', 'Pressed', 'Rest'].map((label) => ({
          id: label,
          label,
          pressed: label === 'Pressed',
          src: preview.src,
        })),
      }))}
      activeId={renders[active]?.[0]}
      frameId={frameId}
      loaded={{}}
      onToggle={(id) => {
        select(renders.findIndex(([name], index) => name === id && index !== active));
        setFrame('Focus');
      }}
      onSelect={setFrame}
      onRetry={() => undefined}
      onOpen={() => undefined}
    />
  );
  const fallback = (
    <RenderImagesGrid
      images={[]}
      state={state === 'empty' ? 'ready' : state}
      onOpen={() => undefined}
      onRetry={() => undefined}
    />
  );
  return (
    <main className="flex min-h-screen justify-center bg-po-bg p-4 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!)}</style>
      {state === 'ready' ? gallery : fallback}
    </main>
  );
}
const meta = {
  title: 'StyleSystem/Design/Activity gallery',
  component: Gallery,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;
export const Playground = { render: () => <Gallery /> };
export const Dark = { render: () => <Gallery dark /> };
export const Loading = { render: () => <Gallery state="loading" /> };
export const LoadingDark = { render: () => <Gallery state="loading" dark /> };
export const Empty = { render: () => <Gallery state="empty" /> };
export const EmptyDark = { render: () => <Gallery state="empty" dark /> };
export const Error = { render: () => <Gallery state="error" /> };
export const ErrorDark = { render: () => <Gallery state="error" dark /> };
