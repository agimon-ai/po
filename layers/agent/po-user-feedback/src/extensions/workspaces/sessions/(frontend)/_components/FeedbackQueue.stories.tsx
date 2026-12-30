import { useState } from 'react';

import type { FeedbackDraft } from '../_lib/feedbackDrafts';
import { emptyDraft } from '../tool/_lib/questionnaireDraft';
import { CUSTOM_DRAFT, FIXED_NOW, MULTI, SINGLE, usePhoneFeedback } from './feedback.fixtures';
import { FeedbackQueue } from './FeedbackQueue';
import type { FeedbackQueueItem } from './FeedbackQueue.types';

const answer = async () => undefined;

/** The durable Activity card: a long question with described options, drafted through its control. */
function DurableTarget() {
  const [draft, setDraft] = useState<FeedbackDraft>(() => ({ answers: emptyDraft(1), step: 0 }));
  const item: FeedbackQueueItem = {
    ...SINGLE,
    card: {
      ...SINGLE.card,
      questions: [
        {
          header: 'Installs',
          question:
            'Allow the system tests to install packed Po tarballs and their dependencies into disposable test directories only? The existing npm/pnpm helpers use --ignore-scripts and may fetch from the registry or populate caches. No workspace installs, releases, or dependency changes.',
          options: [
            {
              label: 'Allow isolated installs',
              description: 'Run packed-consumer system tests, including the migration acceptance checks.',
            },
            { label: 'No installs', description: 'Keep install-dependent tests blocked; run only non-install checks.' },
          ],
        },
      ],
    },
    control: { draft, status: 'ready', hasOtherVersions: false, error: undefined, edit: setDraft },
  };
  return (
    <div className="w-[360px] bg-po-panel p-4">
      <FeedbackQueue items={[item]} now={FIXED_NOW} onAnswer={answer} onDecline={answer} onDismiss={answer} />
    </div>
  );
}
function Target({
  item = SINGLE,
  many = false,
  busy = false,
  folded = false,
  dismissError = false,
  refused = false,
  custom = false,
  removed = false,
}: {
  item?: typeof SINGLE;
  scheme?: 'light' | 'dark';
  many?: boolean;
  busy?: boolean;
  folded?: boolean;
  dismissError?: boolean;
  refused?: boolean;
  custom?: boolean;
  removed?: boolean;
}) {
  const content = removed ? (
    <FeedbackQueue items={[]} now={FIXED_NOW} onAnswer={answer} onDecline={answer} onDismiss={answer} />
  ) : (
    <FeedbackQueue
      items={many || custom ? [MULTI, SINGLE] : [item]}
      now={FIXED_NOW}
      startBusy={busy}
      {...(refused ? { startError: 'This answer could not be saved. Your draft is kept; try again.' } : {})}
      {...(custom ? { startDraft: CUSTOM_DRAFT } : {})}
      onAnswer={answer}
      onDecline={answer}
      onDismiss={answer}
      startCollapsed={folded}
      {...(dismissError ? { startError: 'Could not dismiss this question. Your draft is kept; try again.' } : {})}
    />
  );
  return <div className="bg-po-bg p-4">{content}</div>;
}
const meta = { title: 'UserFeedback/FeedbackQueue', component: Target, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const SeveralQuestions = { render: () => <Target many /> };
export const CustomAndMultiSelect = { render: () => <Target custom /> };
export const Submitting = { render: () => <Target busy /> };
export const Refused = { render: () => <Target custom refused /> };
export const AfterAnswer = { render: () => <Target removed /> };
export const AfterDecline = { render: () => <Target removed /> };
export const AfterExpiry = { render: () => <Target removed /> };
export const AfterWithdraw = { render: () => <Target removed /> };

export const Folded = { render: () => <Target folded /> };
export const DismissBusy = { render: () => <Target folded busy /> };
export const DismissRefused = { render: () => <Target folded dismissError /> };
export const DurableActivityCard = { render: () => <DurableTarget /> };

function PhoneTarget() {
  const item = usePhoneFeedback();
  return <Target item={item} />;
}
export const CapableAppAttached = { render: () => <PhoneTarget /> };
