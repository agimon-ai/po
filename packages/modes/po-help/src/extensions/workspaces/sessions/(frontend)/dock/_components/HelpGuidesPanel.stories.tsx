import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';

import { helpCatalogFixture, helpLongContentFixture } from './helpGuidesFixtures';
import { HelpGuidesPanel } from './HelpGuidesPanel';

type TargetProps = {
  scheme?: 'light' | 'dark';
  state?: 'default' | 'expanded' | 'matching' | 'no-results' | 'empty' | 'long';
};

function Target({ scheme = 'light', state = 'default' }: TargetProps) {
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="h-full"
    >
      <HelpGuidesPanel
        onOpenBrain={() => {}}
        fills={state === 'empty' ? [] : state === 'long' ? helpLongContentFixture : helpCatalogFixture}
        initialQuery={state === 'matching' ? 'token budget' : state === 'no-results' ? 'unicorn' : ''}
        initialExpanded={
          state === 'expanded' ? ['help', 'Help', 'about'] : state === 'long' ? ['example', 'Long', 'long'] : undefined
        }
      />
    </div>
  );
}

const meta = {
  title: 'Help/HelpGuidesPanel',
  tags: ['style-system', 'mockup', 'web'],
  decorators: [
    (Story: () => React.ReactNode) => (
      <div style={{ width: 360, maxWidth: '100vw', height: 640 }}>
        <Story />
      </div>
    ),
  ],
};
export default meta;

export const GuideCopyReview = {
  render: () => (
    <div
      className="h-full"
      ref={(node) => {
        if (node) applyTheme(builtinTheme('po-one-light')!, node);
      }}
    >
      <HelpGuidesPanel
        onOpenBrain={() => {}}
        initialExpanded={['goal', 'Goal', 'about']}
        fills={[
          {
            pluginId: 'goal',
            id: 'Goal',
            order: 0,
            data: {
              version: 1,
              category: 'work',
              label: 'Goal',
              guides: [
                {
                  id: 'about',
                  question: 'What is a goal?',
                  answer:
                    'A goal keeps Po focused on one objective across multiple turns until the work is verified.\nWhen work is idle and can continue, Po reminds the agent. When the agent requests completion, an independent reviewer checks the original evidence.',
                },
              ],
            },
          },
          {
            pluginId: 'outback',
            id: 'Outback',
            order: 1,
            data: {
              version: 1,
              category: 'customise',
              label: 'Outback',
              guides: [
                {
                  id: 'choose',
                  question: 'How do I choose Outback?',
                  answer:
                    'Open Settings > Appearance > Layout. Choose Check compatibility for Outback. If this browser passes the check, select Outback and save. Your phone layout stays the same.',
                },
              ],
            },
          },
        ]}
      />
    </div>
  ),
};
function ReviewsTarget({ expanded }: { expanded: string }) {
  return (
    <div
      className="h-full"
      ref={(node) => {
        if (node) applyTheme(builtinTheme('po-one-light')!, node);
      }}
    >
      <HelpGuidesPanel
        onOpenBrain={() => {}}
        initialExpanded={['review', 'Reviews', expanded]}
        fills={[
          {
            pluginId: 'review',
            id: 'Reviews',
            order: 0,
            data: {
              version: 1,
              category: 'work',
              label: 'Reviews',
              guides: [
                {
                  id: 'settings',
                  question: 'Where can I change review settings?',
                  answer:
                    'Open Settings > Reviews to see the reviews available on this computer. Changes save immediately. Workspaces inherit these settings unless this computer allows a workspace override.',
                },
                {
                  id: 'checks',
                  question: 'What happens if I turn off model review?',
                  answer:
                    'Po skips the model review you turned off. Automated checks and mandatory policies still apply.',
                },
              ],
            },
          },
        ]}
      />
    </div>
  );
}
export const ReviewSettings = { render: () => <ReviewsTarget expanded="settings" /> };
export const ReviewChecks = { render: () => <ReviewsTarget expanded="checks" /> };
export const Playground = { render: () => <Target /> };
export const PlaygroundDark = { render: () => <Target scheme="dark" /> };
export const Expanded = { render: () => <Target state="expanded" /> };
export const ExpandedDark = { render: () => <Target scheme="dark" state="expanded" /> };
export const MatchingSearch = { render: () => <Target state="matching" /> };
export const MatchingSearchDark = { render: () => <Target scheme="dark" state="matching" /> };
export const NoResults = { render: () => <Target state="no-results" /> };
export const NoResultsDark = { render: () => <Target scheme="dark" state="no-results" /> };
export const EmptyCatalog = { render: () => <Target state="empty" /> };
export const EmptyCatalogDark = { render: () => <Target scheme="dark" state="empty" /> };
export const LongContent = { render: () => <Target state="long" /> };
export const LongContentDark = { render: () => <Target scheme="dark" state="long" /> };
