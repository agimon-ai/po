/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. `Playground` is the story the Po style-system extension renders
 * by default. Dark and narrow targets are the same exports rendered with
 * `darkMode` and a 360px width.
 */
import type { ReactNode } from 'react';

import { LoadingState } from './LoadingState';
import { Panel, PanelHeader } from './Panel';

const meta = {
  title: 'Components/LoadingState',
  component: LoadingState,
  tags: ['style-system'],
};

export default meta;

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs text-po-dim uppercase tracking-widest">{label}</span>
      {children}
    </div>
  );
}

export const Playground = {
  render: () => (
    <div className="flex w-screen max-w-full flex-col gap-6 bg-po-bg p-6">
      <Section label="page">
        <LoadingState size="page" label="Loading sessions" />
      </Section>
      <Section label="panel">
        <LoadingState label="Loading worktrees" />
      </Section>
      <Section label="compact">
        <LoadingState size="compact" rows={2} label="Loading tasks" />
      </Section>
      <Section label="inline, under a header">
        <Panel>
          <PanelHeader>Calendar</PanelHeader>
          <LoadingState size="inline" label="Loading events" className="p-3" />
        </Panel>
      </Section>
    </div>
  ),
};

export const Conversation = {
  render: () => (
    <div className="flex h-[502px] w-full flex-col bg-po-bg">
      <LoadingState className="min-h-0 flex-1" label="Loading conversation" />
    </div>
  ),
};
