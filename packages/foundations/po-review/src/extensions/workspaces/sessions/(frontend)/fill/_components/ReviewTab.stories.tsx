import { fixtures, resolveAct, staleAct, storyProps } from './review.fixture';
import { ReviewTabView } from './ReviewTab';

const meta = {
  title: 'Review/ReviewTab',
  component: ReviewTabView,
  tags: ['style-system', 'web'],
};

export default meta;

const tab =
  (
    view: (typeof fixtures)[keyof typeof fixtures] | undefined,
    access: 'interactive' | 'read-only' | 'dormant' | 'offline' = 'interactive',
    act = resolveAct,
    width = 720,
    focusId = 'code-1',
  ) =>
  () => (
    <div className="bg-po-panel" style={{ width }}>
      <ReviewTabView view={view} access={access} act={act} props={storyProps} focusId={focusId} />
    </div>
  );

export const TabNeedsYou = { render: tab(fixtures.needsYou) };
export const TabRunaway = { render: tab(fixtures.runaway) };
export const TabAllClear = { render: tab(fixtures.resumed) };
export const TabSuggestions = { render: tab(fixtures.optionalSuggestions) };
export const TabSuggestionOpen = { render: tab(fixtures.optionalSuggestions, 'interactive', resolveAct, 720, 's1') };
export const TabSuggestionOpenReadOnly = {
  render: tab(fixtures.optionalSuggestions, 'read-only', resolveAct, 720, 's1'),
};
export const TabSuggestionOpenPhone = {
  render: tab(fixtures.optionalSuggestions, 'interactive', resolveAct, 390, 's1'),
};
export const TabGoalWaits = { render: tab(fixtures.goalWaits) };
export const TabActionPending = { render: tab(fixtures.pending) };
export const TabActionFailed = { render: tab(fixtures.failed) };
export const TabStale = { render: tab(fixtures.needsYou, 'interactive', staleAct) };
export const TabReadOnly = { render: tab(fixtures.needsYou, 'read-only') };
export const TabDormant = { render: tab(fixtures.needsYou, 'dormant') };
export const TabOffline = { render: tab(fixtures.needsYou, 'offline') };
export const TabLoading = { render: tab(undefined) };
export const TabPhone = { render: tab(fixtures.needsYou, 'interactive', resolveAct, 390) };
