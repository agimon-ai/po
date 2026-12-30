import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { StoryFrame, STORY_SESSION_ID } from '../../components/Story.fixture.tsx';
import { seedConversationStory, storyEntries, storyTool } from './session.fixture.ts';
import { SessionModelMissing } from './SessionModelMissing.tsx';
import { Timeline } from './Timeline.tsx';

const meta = { title: 'Web/Session/Timeline', component: Timeline, tags: ['style-system'] };
export default meta;
// The renderer's root is inline-block and the virtualized rows are absolute, so
// the frame has no intrinsic width and needs an explicit one to paint.
function frame() {
  return (
    <StoryFrame path={`/session/${STORY_SESSION_ID}`} className="flex h-screen w-screen min-w-0 flex-col bg-po-bg">
      <Timeline />
    </StoryFrame>
  );
}
export const WakeInitiative = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        {
          kind: 'initiative',
          id: 'preview-0',
          slot: 'routine',
          timestamp: 1700000000000,
          thought: 'The overnight build finished. I’ll check the results before your review.',
        },
        {
          kind: 'assistant',
          id: 'preview-1',
          timestamp: 1700000060000,
          thinking: '',
          streaming: false,
          text: 'All 42 checks passed. The report is ready.',
        },
      ],
    });
    return frame();
  },
};
export const WakeInitiativeWithoutThought = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        {
          kind: 'initiative',
          id: 'preview-initiative-empty',
          slot: 'reminder',
          timestamp: 1700000000000,
        },
      ],
    });
    return frame();
  },
};
export const WakeInitiativeLongText = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        {
          kind: 'initiative',
          id: 'preview-initiative-long',
          slot: 'self',
          timestamp: 1700000000000,
          thought:
            'Checking in on the release branch after tests finished. Note that <script>alert(1)</script> and **markdown** must render strictly as plain text without losing readability across narrow viewports.',
        },
      ],
    });
    return frame();
  },
};
export const Playground = {
  render: () => {
    seedConversationStory();
    return frame();
  },
};
export const PostResponseHook = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      lifecycle: { revision: 1, operation: null, paused: false, queue: [], settlementHook: 'story-review-settled' },
    });
    return frame();
  },
};
export const Streaming = {
  render: () => {
    seedConversationStory({
      streaming: true,
      entries: [
        ...storyEntries.slice(0, 3),
        {
          kind: 'assistant',
          id: 'streaming',
          text: 'The component review is in progress...',
          thinking: 'Checking the remaining variants.',
          streaming: true,
        },
      ],
    });
    return frame();
  },
};
export const ToolGroupAndError = {
  render: () => {
    seedConversationStory({
      entries: [
        storyEntries[0]!,
        storyTool,
        {
          ...storyTool,
          id: 'tool-second',
          toolCallId: 'call-second',
          output: 'The requested file could not be read.',
          isError: true,
        },
        {
          kind: 'notice',
          id: 'notice-error',
          text: 'A required component source was unavailable. The review has paused.',
          tone: 'error',
        },
      ],
    });
    return frame();
  },
};
/* mockup: a run holding an image opens, so merging never hides what a call showed. */
export const ToolGroupWithImage = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        storyEntries[0]!,
        storyTool,
        {
          ...storyTool,
          id: 'tool-image',
          toolCallId: 'call-image',
          result: {
            content: [
              {
                type: 'image',
                mimeType: 'image/png',
                data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
              },
            ],
            details: undefined,
          },
        },
      ],
    });
    return frame();
  },
};
/* mockup: a background runner's exit, told in the existing notice row rather than as the person's own bubble. */
export const RunnerFinished = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        storyEntries[0]!,
        storyTool,
        {
          kind: 'notice',
          id: 'notice-runner-finished',
          text: 'Background runner for-i-in-seq-2 finished · exit 0',
          tone: 'info',
          timestamp: 1_700_000_060_000,
        },
        {
          kind: 'notice',
          id: 'notice-runner-failed',
          text: 'Background runner build finished · failed, exit 1',
          tone: 'info',
          timestamp: 1_700_000_120_000,
        },
      ],
    });
    return frame();
  },
};
const compactionStarted = {
  kind: 'notice',
  id: 'compaction-started',
  text: 'Preparing to compact the conversation…',
  tone: 'info',
  timestamp: 1_700_000_000_000,
} as const;
// Preparation is a historical notice, not a persistent running indicator.
export const CompactionStarted = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [storyEntries[0]!, compactionStarted],
    });
    return frame();
  },
};
export const CompactionCompleted = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        storyEntries[0]!,
        compactionStarted,
        {
          kind: 'notice',
          id: 'compaction-completed',
          text: 'Conversation context compacted.',
          tone: 'info',
          timestamp: 1_700_000_060_000,
        },
      ],
    });
    return frame();
  },
};
export const CompactionError = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({
      entries: [
        storyEntries[0]!,
        compactionStarted,
        {
          kind: 'notice',
          id: 'compaction-error',
          text: 'Po autocompact summarization pass 1 failed: Provider unavailable',
          tone: 'error',
          timestamp: 1_700_000_060_000,
        },
      ],
    });
    return frame();
  },
};
// The preview's default theme stays light even when its viewport requests dark mode.
const compactionDarkTheme = themeCssVariables(builtinTheme('po-nord-dark')!) as CSSProperties;
export const CompactionStartedDark = {
  tags: ['mockup'],
  render: () => <div style={compactionDarkTheme}>{CompactionStarted.render()}</div>,
};
export const CompactionCompletedDark = {
  tags: ['mockup'],
  render: () => <div style={compactionDarkTheme}>{CompactionCompleted.render()}</div>,
};
export const CompactionErrorDark = {
  tags: ['mockup'],
  render: () => <div style={compactionDarkTheme}>{CompactionError.render()}</div>,
};
/* Approved target: another agent's intercom messages as named avatar cards, in the transcript's own fills. */
export const IntercomMessages = {
  render: () => {
    seedConversationStory({
      entries: [
        storyEntries[0]!,
        {
          kind: 'intercom',
          id: 'intercom-send',
          intent: 'send',
          name: 'Faris',
          seed: 'faris-c-6',
          role: 'po-developer',
          text: 'The diff is ready for a look. I touched the launch dialog and the model picker.',
          timestamp: 1_700_000_000_000,
        },
        {
          kind: 'intercom',
          id: 'intercom-ask',
          intent: 'ask',
          name: 'Gita',
          seed: 'gita-a-7',
          role: 'po-reviewer',
          text: 'Does the launch dialog need a model default?',
          timestamp: 1_700_000_060_000,
        },
        {
          kind: 'intercom',
          id: 'intercom-reply',
          intent: 'reply',
          name: 'Hugo',
          seed: 'hugo-b-8',
          role: 'po-qa',
          text: 'Yes, ship it.',
          timestamp: 1_700_000_120_000,
        },
        {
          kind: 'intercom',
          id: 'intercom-none',
          intent: 'no_reply',
          name: 'Ines',
          seed: 'ines-d-2',
          role: 'po-developer',
          text: 'No reply.',
          timestamp: 1_700_000_180_000,
        },
      ],
    });
    return frame();
  },
};
// A 1x1 pixel stands in for a screenshot; the thumbnail crops it to its frame.
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAVED = '/Users/me/.po/agent/po-attachments/s/1';
/** A message with a screenshot and a PDF: the reader sees their words and the attachments, not the agent's path notes. */
export const UserAttachments = {
  render: () => {
    seedConversationStory({
      entries: [
        {
          kind: 'user',
          id: 'user-attachments',
          timestamp: 1_700_000_000_000,
          text: [
            'packages/foundations/po-vault should have a settings page. Mockup with stories first.',
            `Attached file "vault-spec.pdf" (application/pdf, 48213 bytes) saved at ${SAVED}/vault-spec.pdf. To send it to a tool's file parameter, pass {"path": "${SAVED}/vault-spec.pdf"}.`,
            `Attached image "Screenshot 2026-11-05 at 2.21.39 pm.png" is also saved at ${SAVED}/shot.png. To send it to a tool's file parameter, pass {"path": "${SAVED}/shot.png"}.`,
          ].join('\n\n'),
          images: [{ data: PIXEL, mimeType: 'image/png' }],
        },
        storyEntries[1]!,
      ],
    });
    return frame();
  },
};
/* mockup: each sender run headed once ("You" with the person icon, the assistant by name, no role pill); the stack sits on top. */
export const SenderRunsAndCardStack = {
  tags: ['mockup'],
  render: () => {
    const at = 1_700_000_000_000;
    seedConversationStory({
      entries: [
        { kind: 'user', id: 'run-1', timestamp: at, text: 'Can you check the runtime file?' },
        {
          kind: 'user',
          id: 'run-2',
          timestamp: at + 30_000,
          text: [
            'Here is the error and my notes, plus @artifact:visual-review/index.md.',
            'Attached file "error.log":\n\nTypeError: cannot read properties of undefined\n    at runtime.ts:130',
            'Referenced context "Canvas":\n\nAuthor document: visual-review/index.md\nregionId: "r1"',
          ].join('\n\n'),
          images: [{ data: PIXEL, mimeType: 'image/png' }],
        },
        {
          kind: 'assistant',
          id: 'run-3',
          timestamp: at + 60_000,
          thinking: '',
          streaming: false,
          text: 'Looking at it now.',
        },
        {
          kind: 'assistant',
          id: 'run-4',
          streaming: false,
          timestamp: at + 90_000,
          thinking: '',
          text: 'The fix is in place. The plan is in @artifact:visual-review/plan.md.',
        },
      ],
    });
    return frame();
  },
};
export const SenderRunsAndCardStackDark = {
  tags: ['mockup'],
  render: () => <div style={compactionDarkTheme}>{SenderRunsAndCardStack.render()}</div>,
};
export const Empty = {
  render: () => {
    seedConversationStory({ entries: [] });
    return frame();
  },
};
export const ModelMissing = {
  tags: ['mockup'],
  render: () => (
    <StoryFrame path={'/session/' + STORY_SESSION_ID} className="flex h-screen w-screen min-w-0 flex-col bg-po-bg">
      <SessionModelMissing />
    </StoryFrame>
  ),
};
export const ModelMissingDark = {
  tags: ['mockup'],
  render: () => <div style={compactionDarkTheme}>{ModelMissing.render()}</div>,
};
