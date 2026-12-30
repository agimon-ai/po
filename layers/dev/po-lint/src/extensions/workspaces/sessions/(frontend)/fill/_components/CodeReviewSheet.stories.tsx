import {
  cleanView,
  errorsOnlyView,
  findings,
  longPathsView,
  pausedView,
  settledView,
  unavailableFindingsView,
} from './codeReview.fixture';
import { CodeReviewSheetView, type CodeReviewSheetViewProps } from './CodeReviewSheet';

const meta = {
  title: 'Vibe lint/CodeReviewSheet',
  component: CodeReviewSheetView,
  tags: ['style-system', 'web'],
};

export default meta;

const noop = () => undefined;
const picked = new Set(
  findings
    .filter((item) => item.ruleId === 'no-console-log')
    .slice(0, 2)
    .map((item) => item.key),
);
const consoleKeys = findings
  .filter((item) => item.ruleId === 'no-console-log' && !item.changed)
  .map((item) => item.key);

/** What source control offers when po-git is installed; without it the sheet shows no link. */
const review = { label: 'Open in review', open: noop };

/** Painted inline at the sheet's own width and a laptop's height; the overlay portal cannot be screenshot. */
function Sheet(props: Partial<CodeReviewSheetViewProps>) {
  return (
    <div className="flex h-[800px] w-[1100px] justify-end bg-po-bg">
      <CodeReviewSheetView
        portal={false}
        view={settledView}
        tab="warnings"
        onTabChange={noop}
        selected={picked}
        onSelectedChange={noop}
        expanded={new Set(['no-console-log'])}
        onToggleRule={noop}
        onAsk={noop}
        {...props}
      />
    </div>
  );
}

export const Playground = {
  render: () => <Sheet onToggleCode={noop} review={review} />,
};

/** One finding opened to the lines around it. */
export const CodeExpanded = {
  render: () => <Sheet openCode={new Set([[...picked][1] ?? ''])} onToggleCode={noop} review={review} />,
};

export const Errors = {
  render: () => <Sheet tab="errors" selected={new Set()} expanded={new Set(['no-any-type', 'handle-errors'])} />,
};

export const RequestFailed = {
  render: () => <Sheet error="None of these findings are current any more." />,
};

export const Empty = {
  render: () => <Sheet view={cleanView} selected={new Set()} expanded={new Set()} />,
};

export const ErrorsOnly = {
  render: () => (
    <Sheet
      view={errorsOnlyView}
      tab="errors"
      selected={new Set()}
      expanded={new Set(['no-any-type', 'handle-errors'])}
    />
  ),
};

export const RuleRequest = {
  render: () => <Sheet selected={new Set()} pendingRule={{ keys: consoleKeys, ruleIds: ['no-console-log'] }} />,
};

export const RuleRequestMultiRule = {
  render: () => (
    <Sheet
      pendingRule={{
        keys: [...picked, 'prefer-named-export:src/alpha/index.ts:'],
        ruleIds: ['no-console-log', 'prefer-named-export'],
      }}
    />
  ),
};

export const Sending = {
  render: () => <Sheet busy comment="Keep the debug log in worker.ts." />,
};

export const Received = {
  render: () => <Sheet selected={new Set()} receipt="Sent to Po: 2 findings" />,
};

export const PartiallyReceived = {
  render: () => <Sheet selected={new Set()} receipt="Po received 1 of 2. The rest changed since the review." />,
};

/** The findings left after Po was asked; the receipt and Cancel stay so the outcome is not lost. */
export const ReceivedListEmpty = {
  render: () => <Sheet view={cleanView} selected={new Set()} expanded={new Set()} receipt="Sent to Po: 2 findings" />,
};

export const FollowUpsPaused = {
  render: () => (
    <Sheet view={pausedView} tab="errors" selected={new Set()} expanded={new Set(['no-any-type', 'handle-errors'])} />
  ),
};

export const UnavailableErrors = {
  render: () => (
    <Sheet
      view={unavailableFindingsView}
      tab="errors"
      selected={new Set()}
      expanded={new Set(['no-any-type', 'handle-errors'])}
    />
  ),
};

export const LongPaths = {
  render: () => <Sheet view={longPathsView} selected={new Set()} />,
};
