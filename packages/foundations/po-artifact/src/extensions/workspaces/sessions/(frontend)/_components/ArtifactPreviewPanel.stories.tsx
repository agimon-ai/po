/*
 * The artifact preview's non-content states, rendered through the real panel. Reads answer 500 so the
 * failures are deterministic; the folder state never reads, its listed files prove it.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { artifacts } from '../_lib/artifactsStore';
import { ArtifactMedia, ArtifactPreviewPanel } from './ArtifactPreviewPanel';

const file = (path: string) => ({ path, name: path.split('/').at(-1)!, size: 1200, modifiedAt: 1 });

// No preview request is forwarded to a live session; every read fails.
globalThis.fetch = async () => new Response('', { status: 500 });
artifacts.update('story', () => ({
  items: [file('canvas/approved/home.png'), file('canvas/approved/checkout-flow-final-review.md'), file('brief.md')],
  loaded: true,
}));

function Frame({ children }: { children: ReactNode }) {
  return <div className="flex h-[520px] w-[560px] flex-col bg-po-bg">{children}</div>;
}

const { props } = slotPropsFixture({ sessionId: 'story' });

const meta = { title: 'Artifacts/PreviewStates', tags: ['style-system', 'mockup', 'web'] };
export default meta;

export const Failed = {
  render: () => (
    <Frame>
      <ArtifactPreviewPanel {...props} sessionId="story" path="brief.md" />
    </Frame>
  ),
};
export const Folder = {
  render: () => (
    <Frame>
      <ArtifactPreviewPanel {...props} sessionId="story" path="canvas/approved/" />
    </Frame>
  ),
};
export const MediaFailed = {
  render: () => (
    <Frame>
      <ArtifactMedia sessionId="story" path="canvas/approved/home.png" revision="1" scope="artifacts" />
    </Frame>
  ),
};
