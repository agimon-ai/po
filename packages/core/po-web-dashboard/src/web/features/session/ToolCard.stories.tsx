import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import type { ToolEntry } from '../../lib/sessionModel.ts';
import { seedConversationStory, storyTool } from './session.fixture.ts';
import { ToolCard } from './ToolCard.tsx';

const meta = { title: 'Web/Session/ToolCard', component: ToolCard, tags: ['style-system'] };
export default meta;
export const Playground = {
  render: () => {
    seedConversationStory();
    const slotProps = slotPropsFixture().props;
    return (
      <StoryFrame>
        <div className="flex flex-col gap-6">
          <ToolCard entry={storyTool} slotProps={slotProps} statuses={{}} />
          <ToolCard
            entry={{ ...storyTool, id: 'running', toolCallId: 'running', output: '', result: null, running: true }}
            slotProps={slotProps}
            statuses={{}}
          />
          <ToolCard
            entry={{ ...storyTool, id: 'hook', toolCallId: 'hook', output: '', result: null, running: true }}
            slotProps={slotProps}
            statuses={{ 'repository-hooks:hook:post': 'Running post-tool hooks for bash (1/2)...' }}
          />
          <ToolCard
            entry={{
              ...storyTool,
              id: 'failed',
              toolCallId: 'failed',
              output: 'The component source could not be loaded.',
              isError: true,
            }}
            slotProps={slotProps}
            statuses={{}}
          />
          <ToolCard
            entry={{
              ...storyTool,
              id: 'long',
              toolCallId: 'long',
              output: Array.from(
                { length: 18 },
                (_, index) => `Review item ${index + 1}: component story verified.`,
              ).join('\n'),
            }}
            slotProps={slotProps}
            statuses={{}}
          />
        </div>
      </StoryFrame>
    );
  },
};

const HASHLINE_OUTPUT = [
  '@file src/lib/cn.ts#a1b2c3d4',
  '   6#nsj|import { twMerge } from "tailwind-merge";',
  '>> 7#qwe|export function cn(...inputs: ClassValue[]): string {',
  '   8#rty|  return twMerge(clsx(inputs));',
].join('\n');

const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

/** Fallback card with hashline output at Activity sheet inner widths: docked drawer (352px) and phone sheet (332px). */
export const NestedHashlineFallback = {
  render: () => {
    seedConversationStory();
    const slotProps = slotPropsFixture().props;
    return (
      <StoryFrame>
        <div className="flex flex-wrap items-start gap-6">
          {['w-88', 'w-83'].map((width) => (
            <div key={width} className={width} ref={openCard}>
              <ToolCard
                entry={{ ...storyTool, id: width, toolCallId: width, output: HASHLINE_OUTPUT }}
                slotProps={slotProps}
                statuses={{}}
              />
            </div>
          ))}
        </div>
      </StoryFrame>
    );
  },
};

/* Phase E: a dark sheet of cards, a running card and a failed card at the template column width. */

function cards(entry: ToolEntry, scheme: 'light' | 'dark') {
  seedConversationStory();
  const slotProps = slotPropsFixture().props;
  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg">
      <StoryFrame className="mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6">
        <div className="flex flex-col gap-6">
          <ToolCard entry={entry} slotProps={slotProps} statuses={{}} />
        </div>
      </StoryFrame>
    </div>
  );
}

const running: ToolEntry = {
  ...storyTool,
  id: 'running',
  toolCallId: 'running',
  output: '',
  result: null,
  running: true,
};
const failed: ToolEntry = {
  ...storyTool,
  id: 'failed',
  toolCallId: 'failed',
  output: 'The component source could not be loaded.',
  isError: true,
};

export const Dark = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory();
    const slotProps = slotPropsFixture().props;
    return (
      <div style={storyTheme('dark')}>
        <StoryFrame>
          <div className="flex flex-col gap-6">
            {[storyTool, running, failed].map((entry) => (
              <ToolCard key={entry.id} entry={entry} slotProps={slotProps} statuses={{}} />
            ))}
          </div>
        </StoryFrame>
      </div>
    );
  },
};
export const Running = { tags: ['mockup'], render: () => cards(running, 'light') };
export const RunningDark = { tags: ['mockup'], render: () => cards(running, 'dark') };
export const Error = { tags: ['mockup'], render: () => cards(failed, 'light') };
export const ErrorDark = { tags: ['mockup'], render: () => cards(failed, 'dark') };
