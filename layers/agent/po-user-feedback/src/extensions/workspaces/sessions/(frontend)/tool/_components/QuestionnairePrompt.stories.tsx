/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The timeline half of the props comes from the contracts
 * package's own testing fixture; the prompt half (the open request and the two
 * ways to settle it) is spelled out here because the fixture covers messages.
 *
 * Each block opens on its first question: the prompt shows one question at a
 * time and the arrow keys walk the rest, which a screenshot cannot press.
 */
import type { ToolPromptDialog } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { type CSSProperties, useEffect, useRef } from 'react';

import { QuestionnairePrompt } from './QuestionnairePrompt';

const TOOL_NAME = 'ask_user_question';
const dialog = (id: string): ToolPromptDialog => ({
  id,
  method: 'select',
  title: TOOL_NAME,
  message: 'answer to continue',
  options: [],
  placeholder: '',
  prefill: '',
});

const props = (id: string, questions: unknown[]) => ({
  ...toolMessagePropsFixture({ toolName: TOOL_NAME, args: { questions }, running: true }).props,
  dialog: dialog(id),
  answer: () => undefined,
  cancel: () => undefined,
});

const SINGLE = [
  {
    header: 'Scope',
    question: 'Which packages should the story batch cover?',
    options: [
      { label: 'All five', description: 'ui, web, git, task and user-feedback' },
      { label: 'Layers only', description: 'skip the two packages with work in flight' },
      { label: 'One package', description: 'land a pattern first, then repeat it' },
    ],
  },
  { header: 'Titles', question: 'Which title prefix belongs to a layer package?', options: [] },
];

const MULTI = [
  {
    header: 'Verification',
    question: 'Which checks must a story pass before it lands?',
    multiSelect: true,
    options: [
      { label: 'Renders', description: 'the style-system renderer returns a PNG' },
      { label: 'Formatted', description: 'oxfmt leaves the file alone' },
      { label: 'Typechecked', description: 'tsc --noEmit is clean', preview: 'pnpm exec tsc --noEmit' },
    ],
  },
];

const conceptImage = new URL('./concept-preview.svg?no-inline', import.meta.url).pathname;
const CONCEPTS = [
  {
    header: 'Design choice',
    question: 'Which direction feels right for the feedback panel?',
    options: [
      {
        label: 'A. Side-by-side',
        description: 'Keep choices visible beside a larger preview',
        preview: `![Side-by-side concept wireframe](${conceptImage})\n\nChoices stay visible while you compare each concept.`,
      },
      {
        label: 'B. Image-first',
        description: 'Give the preview more space',
        preview:
          '## Image-first\n\nA larger image with a shorter list of choices.\n\nUseful when the visual details matter most.',
      },
      { label: 'C. Compact', description: 'Keep everything close to the conversation' },
    ],
  },
  { header: 'Details', question: 'How much detail would you like?', options: [{ label: 'Short' }, { label: 'Full' }] },
];

const meta = {
  title: 'UserFeedback/QuestionnairePrompt',
  component: QuestionnairePrompt,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex max-w-3xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">single select · question 1 of 2</span>
        <QuestionnairePrompt {...props('q-single', SINGLE)} />
      </div>

      <div className="flex max-w-3xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">multi select · one question</span>
        <QuestionnairePrompt {...props('q-multi', MULTI)} />
      </div>
    </div>
  ),
};

export const DesignChoice = {
  render: () => (
    <div className="bg-po-bg p-6">
      <QuestionnairePrompt {...props('q-concepts', CONCEPTS)} />
    </div>
  ),
};

/**
 * The fold target: open or folded to the step bar, in either shipped theme, at a
 * composer width so the bar cannot shrink to its content. The renderer cannot
 * press buttons, so a folded story presses fold once on mount.
 */
function FoldTarget({ folded, scheme }: { folded: boolean; scheme: 'light' | 'dark' }) {
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (folded) frame.current?.querySelector<HTMLButtonElement>('[data-testid="questionnaire-collapse"]')?.click();
  }, [folded]);
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      ref={frame}
      style={(theme ? { ...themeCssVariables(theme), colorScheme: scheme } : {}) as CSSProperties}
      className="min-h-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <div className="flex w-3xl flex-col gap-3">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          {folded ? 'folded · reading the conversation' : 'open · question 1 of 2'}
        </span>
        <p className="text-lg">Po has a question before continuing. Whenever you are ready.</p>
        <QuestionnairePrompt {...props(`q-${scheme}`, SINGLE)} />
      </div>
    </div>
  );
}

export const OpenLight = { render: () => <FoldTarget folded={false} scheme="light" /> };
export const OpenDark = { render: () => <FoldTarget folded={false} scheme="dark" /> };
export const FoldedLight = { render: () => <FoldTarget folded scheme="light" /> };
export const FoldedDark = { render: () => <FoldTarget folded scheme="dark" /> };

/** A short mobile viewport with the same shrinking frame as the composer prompt. */
export const Mobile = {
  render: () => (
    <div className="flex h-dvh flex-col overflow-hidden bg-po-bg font-sans text-po-text">
      <div className="shrink-0 border-b border-po-border p-4 text-lg">Po has a question</div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1" />
        <div className="flex min-h-0 flex-col px-3 pt-3 pb-2.5">
          <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-po-edge-magenta bg-po-deep">
            <div className="flex min-h-0 flex-col">
              <QuestionnairePrompt {...props('q-mobile', CONCEPTS)} />
            </div>
          </div>
        </div>
      </div>
    </div>
  ),
};
