import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { Button, PaletteIcon } from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { RENDER_IMAGES as images } from './renderImageFixtures';
import { RenderImagesGrid, RenderImageViewer, type RenderImageTile } from './RenderImagesView';

const noop = () => undefined;

function ActivityCard({ children }: { children: ReactNode }) {
  return (
    <section className="w-80 rounded-md border border-po-border bg-po-panel font-sans text-po-text">
      <h2 className="flex items-center gap-2 px-3 py-3 text-base font-semibold text-po-hi">
        <PaletteIcon className="h-4 w-4" />
        Style system
      </h2>
      {children}
    </section>
  );
}

function InteractiveTarget() {
  const [selected, setSelected] = useState<RenderImageTile | null>(null);
  return selected ? (
    <div className="flex h-screen flex-col bg-po-bg font-sans">
      <Button variant="ghost" onClick={() => setSelected(null)} className="self-start">
        Back to renders
      </Button>
      <RenderImageViewer image={selected} state="ready" />
    </div>
  ) : (
    <ActivityCard>
      <RenderImagesGrid
        images={images}
        state="ready"
        onOpen={(id) => setSelected(images.find((image) => image.id === id) ?? null)}
      />
    </ActivityCard>
  );
}

const meta = {
  title: 'StyleSystem/Render images',
  component: RenderImagesGrid,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <ActivityCard>
      <RenderImagesGrid images={images} state="ready" onOpen={noop} />
    </ActivityCard>
  ),
};
export const Dark = {
  render: () => (
    <>
      <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
      <ActivityCard>
        <RenderImagesGrid images={images} state="ready" onOpen={noop} />
      </ActivityCard>
    </>
  ),
};
export const More = {
  render: () => (
    <ActivityCard>
      <RenderImagesGrid images={images} state="ready" onOpen={noop} hasMore onMore={noop} />
    </ActivityCard>
  ),
};
export const Interactive = { render: () => <InteractiveTarget /> };
export const Empty = {
  render: () => (
    <ActivityCard>
      <RenderImagesGrid images={[]} state="ready" onOpen={noop} />
    </ActivityCard>
  ),
};
export const Loading = {
  render: () => (
    <ActivityCard>
      <RenderImagesGrid images={[]} state="loading" onOpen={noop} />
    </ActivityCard>
  ),
};
export const Error = {
  render: () => (
    <ActivityCard>
      <RenderImagesGrid images={images.slice(0, 3)} state="error" onOpen={noop} onRetry={noop} />
    </ActivityCard>
  ),
};
export const Missing = {
  render: () => (
    <ActivityCard>
      <RenderImagesGrid
        images={[images[0]!, { id: 'removed', label: 'Components/Dialog · Open' }, ...images.slice(2)]}
        state="ready"
        onOpen={noop}
      />
    </ActivityCard>
  ),
};
export const Viewer = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <RenderImageViewer image={images[0]!} state="ready" />
    </div>
  ),
};
export const ViewerWithAuthor = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <RenderImageViewer image={images[0]!} state="ready" onOpenInAuthor={noop} />
    </div>
  ),
};
export const ViewerDark = {
  render: () => (
    <>
      <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
      <div className="h-screen bg-po-bg font-sans">
        <RenderImageViewer image={images[1]!} state="ready" />
      </div>
    </>
  ),
};
export const ViewerLoading = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <RenderImageViewer image={images[0]!} state="loading" />
    </div>
  ),
};
export const ViewerError = {
  render: () => (
    <div className="h-screen bg-po-bg font-sans">
      <RenderImageViewer image={{ id: 'removed', label: 'Components/Dialog · Open' }} state="error" onRetry={noop} />
    </div>
  ),
};
