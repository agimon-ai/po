import { CUSTOM_DRAFT, FIXED_NOW, MULTI, SINGLE } from './feedback.fixtures';
import { FeedbackQueue } from './FeedbackQueue';
import { HomeFeedback } from './HomeFeedback';

const answer = async () => undefined;
function Target({
  scheme: _scheme = 'light',
  many = false,
  busy = false,
  folded = false,
  dismissError = false,
  refused = false,
  custom = false,
  removed = false,
}: {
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
    <HomeFeedback
      items={many || custom ? [MULTI, SINGLE] : [SINGLE]}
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
const meta = { title: 'UserFeedback/HomeFeedback', component: Target, tags: ['style-system', 'mockup'] };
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
