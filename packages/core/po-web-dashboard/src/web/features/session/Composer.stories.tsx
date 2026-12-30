import { defineWebPlugin, type DialogPromptRenderProps, HOST_SLOTS } from '@agimon-ai/po-core/web';
import { Button, OptionRow } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { installWebPlugins } from '../../lib/pluginRegistry.ts';
import type { SessionState } from '../../lib/sessionModel.ts';
import { Composer } from './Composer.tsx';
import { queuedEntries, seedConversationStory } from './session.fixture.ts';

const meta = { title: 'Web/Session/Composer', component: Composer, tags: ['style-system'] };
export default meta;

function frame() {
  return (
    <StoryFrame className="flex min-h-screen w-screen flex-col justify-end bg-po-bg">
      <Composer />
    </StoryFrame>
  );
}
export const Playground = {
  render: () => {
    seedConversationStory({}, { draft: 'Review the component styling and add the missing stories.' });
    return frame();
  },
};
export const Empty = {
  render: () => {
    seedConversationStory();
    return frame();
  },
};
export const Streaming = {
  render: () => {
    const queue = queuedEntries.map(({ id, text }) => ({
      id,
      text,
      delivery: 'followUp' as const,
      scheduling: 'held' as const,
      disposition: 'pending' as const,
    }));
    seedConversationStory(
      {
        streaming: true,
        entries: queue.map((entry) => ({ ...entry, kind: 'queued' })),
        lifecycle: { revision: 1, operation: { id: 'story-run', kind: 'run', status: 'open' }, paused: false, queue },
      },
      { draft: 'Also check the mobile layout.' },
    );
    return frame();
  },
};
export const Attachments = {
  render: () => {
    seedConversationStory(
      {},
      {
        draft: 'Review these files.',
        attachments: [
          {
            id: 'story-source',
            kind: 'text',
            name: 'a-long-component-name.stories.tsx',
            content: 'export const Playground = {};',
            size: 29,
          },
          {
            id: 'story-file',
            kind: 'file',
            name: 'release-notes.pdf',
            size: 48213,
            mimeType: 'application/pdf',
            path: '/home/po/.pi/agent/attachments/story/release-notes.pdf',
          },
          {
            id: 'story-context',
            kind: 'context',
            name: 'Component review notes',
            content: 'Check spacing and semantic colors.',
            size: 34,
            contextKind: 'note',
            contextId: 'story-note',
            source: 'story',
          },
        ],
        attachmentError: 'The last attachment exceeds the size limit. The other files are ready to send.',
      },
    );
    return frame();
  },
};
export const Commands = {
  render: () => {
    seedConversationStory(
      {
        commands: [
          { name: 'review', description: 'Review the current component changes' },
          { name: 'resume', description: 'Resume a saved task' },
        ],
      },
      { draft: '/r', caret: 2 },
    );
    return frame();
  },
};

/* Phase E: dark, quiet question prompts, a composer Region customization framing a prompt, and an approval. */

function DarkFrame({ children }: { children: ReactNode }) {
  return (
    <div style={storyTheme('dark')} className="min-h-screen w-screen">
      {children}
    </div>
  );
}

const QUESTION: SessionState['dialog'] = {
  id: 'story-question',
  method: 'select',
  title: 'Which layout should be reviewed first?',
  message: 'The agent is waiting for your answer.',
  options: ['Desktop workspace', 'Mobile workspace'],
  placeholder: '',
  prefill: '',
};
const APPROVAL: SessionState['dialog'] = {
  id: 'story-approval',
  method: 'confirm',
  title: 'Run the project checks?',
  message: 'pnpm nx run-many -t test,typecheck runs in this workspace.',
  options: [],
  placeholder: '',
  prefill: '',
};

/** A story-only question prompt in the shared prompt frame: options as rows, Cancel as the quiet way out. */
const QUESTION_PROMPT = defineWebPlugin({
  id: 'story-question-prompt',
  fills: [
    {
      slot: HOST_SLOTS.dialogPrompt,
      id: 'question',
      data: {
        claims: (dialog: { method: string }) => dialog.method === 'select',
        component: ({ dialog, answer, cancel }: DialogPromptRenderProps) => (
          <section className="flex flex-col gap-3 p-4">
            <h2 className="text-base font-semibold text-po-hi">{dialog.title}</h2>
            <p className="text-sm text-po-dim">{dialog.message}</p>
            <div className="flex flex-col gap-2">
              {dialog.options.map((option) => (
                <OptionRow key={option} onClick={() => answer(option)}>
                  {option}
                </OptionRow>
              ))}
            </div>
            <div className="flex justify-end">
              <Button variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </Button>
            </div>
          </section>
        ),
      },
    },
  ],
});

/** A story-only approval prompt: what will run, then Deny and Approve. */
const APPROVAL_PROMPT = defineWebPlugin({
  id: 'story-approval-prompt',
  fills: [
    {
      slot: HOST_SLOTS.dialogPrompt,
      id: 'approval',
      data: {
        claims: (dialog: { method: string }) => dialog.method === 'confirm',
        component: ({ dialog, answer, cancel }: DialogPromptRenderProps) => (
          <section className="flex flex-col gap-3 p-4">
            <h2 className="text-base font-semibold text-po-hi">{dialog.title}</h2>
            <code className="rounded-md bg-po-panel px-2.5 py-1.5 font-mono text-sm break-words text-po-text">
              {dialog.message}
            </code>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={cancel}>
                Deny
              </Button>
              <Button size="sm" onClick={() => answer('true')}>
                Approve
              </Button>
            </div>
          </section>
        ),
      },
    },
  ],
});

/** A person's composer customization: a labelled frame around whatever the composer region holds. */
const REGION_CUSTOMIZATION = defineWebPlugin({
  id: 'story-composer-region',
  fills: [
    {
      slot: HOST_SLOTS.composerRegion,
      id: 'frame',
      component: ({ children }: { children?: ReactNode }) => (
        <div className="flex flex-col gap-1">
          <p className="px-5 text-sm text-po-dim">Customized composer region</p>
          {children}
        </div>
      ),
    },
  ],
});

function prompt(dialog: SessionState['dialog'], plugins: Parameters<typeof installWebPlugins>[0]) {
  seedConversationStory({ streaming: true, dialog });
  installWebPlugins(plugins);
  return (
    <StoryFrame className="flex min-h-screen w-screen flex-col justify-end bg-po-bg">
      <Composer quiet />
    </StoryFrame>
  );
}

export const Dark = {
  tags: ['mockup'],
  render: () => {
    seedConversationStory({}, { draft: 'Review the component styling and add the missing stories.' });
    return <DarkFrame>{frame()}</DarkFrame>;
  },
};
/** The quiet composer gives its place to a question prompt in the magenta prompt frame. */
export const QuestionPromptQuiet = { tags: ['mockup'], render: () => prompt(QUESTION, [QUESTION_PROMPT]) };
export const QuestionPromptQuietDark = {
  tags: ['mockup'],
  render: () => <DarkFrame>{prompt(QUESTION, [QUESTION_PROMPT])}</DarkFrame>,
};
/** A composer Region customization frames the prompt too, since the prompt renders inside the Region. */
export const QuestionPromptRegion = {
  tags: ['mockup'],
  render: () => prompt(QUESTION, [QUESTION_PROMPT, REGION_CUSTOMIZATION]),
};
/** An approval takes the composer's place in the quiet shape. */
export const ApprovalQuiet = { tags: ['mockup'], render: () => prompt(APPROVAL, [APPROVAL_PROMPT]) };
export const ApprovalQuietDark = {
  tags: ['mockup'],
  render: () => <DarkFrame>{prompt(APPROVAL, [APPROVAL_PROMPT])}</DarkFrame>,
};

export const Play = {
  render: () => {
    seedConversationStory({ streaming: true });
    return (
      <StoryFrame className="flex min-h-screen flex-col justify-end bg-po-bg p-6">
        <div className="max-w-md">
          <Composer play inset="none" playControls={<Button>Model</Button>} />
        </div>
      </StoryFrame>
    );
  },
};
