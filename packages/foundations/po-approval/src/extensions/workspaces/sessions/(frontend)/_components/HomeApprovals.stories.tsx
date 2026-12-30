import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import {
  ArrowRightIcon,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ExternalLinkIcon,
  FolderIcon,
  ShieldIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import {
  approvalOrigin,
  buildPinnedHtmlReportDocument,
  formatBytes,
  type HomeApproval,
  pinnedReportRef,
} from '../_lib/approvalActivityModel';
import {
  goneCard,
  homeApprovalFixtures,
  journeyFixtures,
  pileFixtures,
  reportCard,
  reportHtmlFixture,
  workspaceCards,
} from '../_lib/approvalFixtures';
import { useHomeRequest } from '../_lib/useHomeRequest';
import { HomeApprovals } from './HomeApprovals';
import type { HomeApprovalsProps } from './HomeApprovals.types';

/** Home's main column at its usual width, with answers resolving locally so the states can be tried. */
function HomeTarget({
  approvals,
  scheme = 'dark',
  wide = false,
  ...start
}: {
  approvals: readonly HomeApproval[];
  scheme?: 'light' | 'dark';
  wide?: boolean;
} & Pick<HomeApprovalsProps, 'startAt' | 'startCard' | 'offline' | 'snapshotError' | 'onRetry'>) {
  const [items, setItems] = useState(approvals);
  const [opened, setOpened] = useState<string>();
  const drop = (target: HomeApproval) => setItems((current) => current.filter((item) => item !== target));
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <div className={`flex flex-col gap-4 ${wide ? 'max-w-5xl' : 'max-w-2xl'}`}>
        <HomeApprovals
          approvals={items}
          onDecide={(target, decision) =>
            decision === 'approve'
              ? setItems((current) =>
                  current.map((item) =>
                    item === target ? { ...item, card: { ...item.card, state: 'approved' as const } } : item,
                  ),
                )
              : drop(target)
          }
          onDismiss={drop}
          onOpenSession={setOpened}
          {...start}
        />
        {opened ? <p className="text-sm text-po-dim">Opened {opened}</p> : null}
      </div>
    </div>
  );
}

const meta = { title: 'Approval/HomeApprovals', tags: ['style-system', 'mockup', 'web'] };
export default meta;

export const Populated = { render: () => <HomeTarget approvals={homeApprovalFixtures} /> };
/** 27 requests from three sessions: one at a time, waiting ones first, approved ones at the end. */
export const Pile = { render: () => <HomeTarget approvals={pileFixtures} /> };
export const PileLight = { render: () => <HomeTarget approvals={pileFixtures} scheme="light" /> };
export const PopulatedLight = { render: () => <HomeTarget approvals={homeApprovalFixtures} scheme="light" /> };
export const OneRequest = { render: () => <HomeTarget approvals={homeApprovalFixtures.slice(0, 1)} /> };
export const SessionGone = {
  render: () => (
    <HomeTarget
      approvals={[
        {
          sessionId: 'session-old',
          card: { ...goneCard, sessionName: 'Release v1.2', workspaceName: 'po-studio' },
        },
      ]}
    />
  ),
};
export const AnswerRefused = {
  render: () => (
    <HomeTarget
      approvals={homeApprovalFixtures.map((item, index) =>
        index === 0 ? { ...item, error: 'This approval already changed. Its card shows where it is now.' } : item,
      )}
    />
  ),
};
/** Nothing waits: the card draws nothing, so Home shows no frame. */
export const Empty = { render: () => <HomeTarget approvals={[]} /> };
export const OfflineCached = {
  render: () => <HomeTarget approvals={homeApprovalFixtures} offline onRetry={() => undefined} />,
};
export const OfflineEmpty = {
  render: () => <HomeTarget approvals={[]} offline onRetry={() => undefined} />,
};
export const TransientRefreshError = {
  render: () => (
    <HomeTarget approvals={homeApprovalFixtures} snapshotError="Could not refresh" onRetry={() => undefined} />
  ),
};

/** The approved journey, frame 1: request 3 of 27, from Release v1.3, every fact in the card. */
export const Journey = { render: () => <HomeTarget approvals={journeyFixtures} startAt={2} scheme="light" /> };
export const JourneyDark = { render: () => <HomeTarget approvals={journeyFixtures} startAt={2} /> };
/** A wide window: the same card in two columns, the exact text whole. */
export const JourneyWide = { render: () => <HomeTarget approvals={journeyFixtures} startAt={2} scheme="light" wide /> };
export const JourneyRejecting = {
  render: () => (
    <HomeTarget
      approvals={journeyFixtures}
      startAt={2}
      scheme="light"
      startCard={{ startRejecting: 'Use the cached dependencies instead' }}
    />
  ),
};

/* Target compositions for the approval UX refinement (Gate A), built from shared parts and Step 5 helpers. */

function TargetHomeFrame({ scheme = 'light', children }: { scheme?: 'light' | 'dark'; children: ReactNode }) {
  return (
    <div
      ref={(node) => {
        if (!node) return;
        const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!;
        applyTheme(theme, node);
        applyTheme(theme, node.ownerDocument.documentElement);
      }}
      className="min-h-screen w-screen bg-po-bg p-3 font-sans text-po-text sm:p-6"
    >
      <div className="flex max-w-3xl flex-col gap-4">{children}</div>
    </div>
  );
}

function TargetWorkspaceHeading({ name }: { name?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ShieldIcon aria-hidden className="size-5 shrink-0 text-po-dim" />
      <h2 className="min-w-0 text-xl font-semibold break-words text-po-hi">
        {name ? `Approvals in ${name}` : 'Approvals in this workspace'}
      </h2>
      <Badge tone="neutral" size="xs">
        This workspace only
      </Badge>
    </div>
  );
}

function TargetHomeRow({ item }: { item: HomeApproval }) {
  const { card } = item;
  const report = pinnedReportRef(card);
  return (
    <li className="@container flex flex-col gap-3 px-4 py-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-sm font-medium text-po-magenta">Waiting for you</p>
        <p className="text-base font-medium break-words text-po-hi">{card.title}</p>
        <p className="text-sm break-words text-po-dim">{approvalOrigin(card)}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" className="min-h-11 text-po-green">
          Open session
          <ArrowRightIcon aria-hidden className="size-4" />
        </Button>
        {card.report ? (
          <Button size="sm" variant="outline" className="min-h-11">
            <ExternalLinkIcon aria-hidden className="size-4" />
            Open report{report ? ` · ${formatBytes(report.sizeBytes)}` : ''}
          </Button>
        ) : null}
        {card.artifactFolder && !card.sessionGone ? (
          <Button size="sm" variant="ghost" className="min-h-11">
            <FolderIcon aria-hidden className="size-4" />
            Open folder
          </Button>
        ) : null}
      </div>
      <div className="flex flex-col gap-2 @sm:flex-row @sm:justify-end">
        <Button variant="primary" className="min-h-11">
          Approve
        </Button>
        <Button variant="outline" className="min-h-11">
          Reject
        </Button>
        <Button variant="ghost" className="min-h-11">
          Later
        </Button>
      </div>
    </li>
  );
}

/** Workspace dashboard queue: scoped heading and badge, the same card actions as Home. */
export const WorkspaceScoped = {
  render: () => (
    <TargetHomeFrame>
      <TargetWorkspaceHeading name={workspaceCards[0]?.card.workspaceName} />
      <ul className="flex flex-col divide-y divide-po-border rounded-xl border border-po-border bg-po-panel">
        {workspaceCards.map((item) => (
          <TargetHomeRow key={item.card.id} item={item} />
        ))}
      </ul>
    </TargetHomeFrame>
  ),
};
/** Nothing waits here: the fallback heading and the shared empty state. */
export const WorkspaceScopedEmpty = {
  render: () => (
    <TargetHomeFrame>
      <TargetWorkspaceHeading />
      <EmptyState
        size="panel"
        icon={<ShieldIcon aria-hidden />}
        title="Nothing waiting here"
        description="When an assistant in this workspace asks before acting, the request shows up here."
      />
    </TargetHomeFrame>
  ),
};

function TargetReportDialog() {
  const pin = pinnedReportRef(reportCard);
  const { html } = buildPinnedHtmlReportDocument(reportHtmlFixture, reportCard.report?.path ?? 'report.html', []);
  return (
    <Dialog open>
      <DialogContent
        aria-describedby={undefined}
        className="inset-0 top-0 left-0 h-dvh max-h-none w-screen max-w-none translate-x-0 translate-y-0 rounded-none"
      >
        <DialogHeader dismissible closeLabel="Close report">
          <DialogTitle>{reportCard.report?.label}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2 border-b border-po-border px-4 py-2 text-sm text-po-dim">
          <Badge tone="blue" size="xs">
            Saved when requested
          </Badge>
          {pin ? <span>{formatBytes(pin.sizeBytes)}</span> : null}
          <details className="min-w-0">
            <summary className="cursor-pointer text-po-green">Verified</summary>
            <span className="font-mono text-sm break-all">SHA-256 {pin?.sha256}</span>
          </details>
          <span className="min-w-0 flex-1" />
          <Button size="sm" variant="ghost" className="min-h-11">
            <FolderIcon aria-hidden className="size-4" />
            Open folder
          </Button>
        </div>
        <iframe
          title={reportCard.report?.label}
          sandbox=""
          srcDoc={html}
          className="min-h-0 w-full flex-1 border-0 bg-po-panel"
        />
      </DialogContent>
    </Dialog>
  );
}

/** Home opens the pinned report in a full-viewport dialog, scriptless and offline. */
export const HomeReportOpen = {
  render: () => (
    <TargetHomeFrame>
      <ul className="flex flex-col divide-y divide-po-border rounded-xl border border-po-border bg-po-panel">
        <TargetHomeRow item={{ sessionId: 'session-release', card: reportCard }} />
      </ul>
      <TargetReportDialog />
    </TargetHomeFrame>
  ),
};

const buildIntent = { sessionId: 'build', workspaceId: 'outback', requestId: 'B', revision: 3 };
function ExactBuildRequest() {
  const [items, setItems] = useState(() =>
    ['A', 'B'].map((id) => ({
      sessionId: 'build',
      card: {
        ...homeApprovalFixtures[0]!.card,
        id,
        revision: 3,
        workspaceId: 'outback',
        workspaceName: 'Outback',
        sessionName: 'Build',
        title: 'Request ' + id + ' · Revision 3',
        operation: { kind: 'tool' as const, name: 'write' },
        summary: 'Allow Build to save the camp preview?',
        details: [
          { label: 'Write one file', value: 'previews/camp.png' },
          { label: 'Impact', value: 'Replaces the previous preview.' },
        ],
        state: 'pending' as const,
      },
    })),
  );
  const request = useHomeRequest(
    items,
    (_, id, pending) => (pending?.includes(id) ? 'pending' : 'resolved-elsewhere'),
    async () => true,
    false,
    buildIntent,
  );
  const drop = (row: HomeApproval) => setItems((all) => all.filter((item) => item !== row));
  return (
    <div className="w-screen max-w-lg p-4">
      Office Mac
      <HomeApprovals {...request} onDismiss={drop} onDecide={drop} />
    </div>
  );
}
export const OutbackExactRequest = { render: () => <ExactBuildRequest /> };
