import { useState } from 'react';

import { FIXED_NOW, useTripQuestion } from './feedback.fixtures';
import { FeedbackQueue } from './FeedbackQueue';
function Target({
  away = false,
  revised = false,
  scheme = 'light',
}: {
  away?: boolean;
  revised?: boolean;
  scheme?: 'light' | 'dark';
}) {
  const item = useTripQuestion(away, revised);
  const [done, setDone] = useState(false);
  const finish = async () => {
    setDone(true);
    return undefined;
  };
  const question = (
    <FeedbackQueue items={done ? [] : [item]} now={FIXED_NOW} onAnswer={finish} onDecline={finish} onDismiss={finish} />
  );
  return (
    <div data-theme={scheme} className="w-screen bg-po-bg p-5">
      {question}
    </div>
  );
}
const meta = { title: 'UserFeedback/InlineQuestion', component: Target, tags: ['style-system'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const InlineQuestionLight = { render: () => <Target /> };
export const InlineQuestionDark = { render: () => <Target scheme="dark" /> };
export const QuestionAwayLight = { render: () => <Target away /> };
export const QuestionAwayDark = { render: () => <Target away scheme="dark" /> };
export const Revised = { render: () => <Target revised /> };
