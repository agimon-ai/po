import { t } from '@agimon-ai/po-core/web';

import { fixtures, ReviewDockFrame } from './review.fixture';
import { ReviewActivityBodyView } from './ReviewActivityBody';

const meta = {
  title: 'Review/ReviewActivityBody',
  component: ReviewActivityBodyView,
  tags: ['style-system', 'web'],
};

export default meta;

const card = (view: (typeof fixtures)[keyof typeof fixtures]) => () => (
  <div className="bg-po-bg p-6">
    <ReviewDockFrame>
      <ReviewActivityBodyView view={view} t={t} />
    </ReviewDockFrame>
  </div>
);

export const CardAllClear = { render: card(fixtures.allClear) };
export const CardWorkingOnItsOwn = { render: card(fixtures.workingOnItsOwn) };
export const CardOptionalSuggestions = { render: card(fixtures.optionalSuggestions) };
export const CardNeedsYou = { render: card(fixtures.needsYou) };
export const CardRunaway = { render: card(fixtures.runaway) };
export const CardGoalWaits = { render: card(fixtures.goalWaits) };
export const CardOff = { render: card(fixtures.off) };
