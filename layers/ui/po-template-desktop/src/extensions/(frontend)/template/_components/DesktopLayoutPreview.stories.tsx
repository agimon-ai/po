import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { installWebPlugins, type ToolEntry } from '@agimon-ai/po-web-dashboard';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

import { DesktopLayoutPreview } from './DesktopLayoutPreview';
import { DesktopQuietTurn } from './DesktopSessionWindow';

const meta = {
  title: 'Templates/Desktop/Layout preview',
  component: DesktopLayoutPreview,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** The miniature at the size the settings picker draws it, in each built-in theme. */
function Frame({ theme }: { theme: string }) {
  return (
    <div style={themeCssVariables(builtinTheme(theme)!) as CSSProperties} className="bg-po-bg p-4">
      <div className="aspect-video w-72 overflow-hidden rounded border border-po-border-soft bg-po-bg">
        <DesktopLayoutPreview />
      </div>
    </div>
  );
}

export const Playground = {
  render: () => (
    <div className="flex">
      <Frame theme="po-one-light" />
      <Frame theme="po-nord-dark" />
    </div>
  ),
};

function ActivitySummaries({ theme }: { theme: string }) {
  installWebPlugins([
    defineWebPlugin({
      id: 'desktop-story-activity',
      toolRenderers: [
        { tools: ['intercom'], message: () => null, activity: () => ['To Bea: Check the downstream bridge callers'] },
        { tools: ['exec'], message: () => null, activity: () => ['Remembered: Keep compatibility exports'] },
      ],
    }),
  ]);
  const sequence = ['read', 'intercom', 'grep', 'exec'].map((name): ToolEntry => ({
    kind: 'tool',
    id: name,
    toolCallId: name,
    name,
    args: {},
    argSummary: '',
    result: null,
    output: '',
    running: false,
    isError: false,
  }));
  return (
    <div
      style={themeCssVariables(builtinTheme(theme)!) as CSSProperties}
      className="min-h-screen bg-po-bg p-4 font-sans"
    >
      <DesktopQuietTurn
        dense
        sessionId="desktop-story"
        turn={{ kind: 'turn', id: 'desktop-story-turn', entries: sequence, sequence, settled: true }}
        slotProps={slotPropsFixture().props}
        statuses={{}}
        renderEntry={() => null}
      />
    </div>
  );
}

export const ActivitySummariesLight = { render: () => <ActivitySummaries theme="po-one-light" /> };
export const ActivitySummariesDark = { render: () => <ActivitySummaries theme="po-nord-dark" /> };
