import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { useT } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme, THEME_ATTRIBUTE } from '@agimon-ai/po-theme';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  EmptyState,
  LoadingState,
  Panel,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useState } from 'react';

import { orgChartGraph } from '../../lib/orgChartGraph';
import type { OrgChartHost } from '../../lib/orgChartModel';
import { AssistantDecisionInspector } from './AssistantDecisionInspector';
import { OrgChartCanvas, type OrgCanvasSelection } from './OrgChartCanvas';
import { inspectorModel, parsePeerId, peerId } from './orgChartInspectorModel';
import { OrgChartWorkbench } from './OrgChartWorkbench';

const meta = { title: 'Web/OrganizationChart', tags: ['style-system', 'mockup'] };
export default meta;

const computers = [
  { id: 'studio', name: 'Studio Mac' },
  { id: 'laptop', name: 'Work Laptop' },
  { id: 'cloud', name: 'Po Cloud' },
];
const target = 'min-h-11 min-w-11 motion-reduce:transition-none';

type ReviewState = 'ready' | 'overlap' | 'unavailable' | 'unresolved' | 'stale' | 'clear' | 'clear-overlap' | 'denied';

function ClearImpact({ overlap }: { overlap: boolean }) {
  return (
    <ul className="space-y-2 text-po-dim">
      <li>
        <code>ws_build_01</code> · Reports to Home
      </li>
      <li>
        {overlap ? (
          <>
            <code>ws_shared_04</code> · Reports to Core
          </>
        ) : (
          <>
            <code>ws_legacy_03</code> · Reports to Home
          </>
        )}
      </li>
    </ul>
  );
}

function ClearDialog({ overlap = false, open = false }: { overlap?: boolean; open?: boolean }) {
  const [cleared, setCleared] = useState(false);
  return (
    <Dialog defaultOpen={open}>
      <DialogTrigger asChild>
        <Button className={target} disabled={cleared}>
          Clear repository approval
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Clear repository approval?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            Review where the saved members will report. No workspace or session is deleted or restarted.
          </DialogDescription>
          <ClearImpact overlap={overlap} />
          <DialogFooter className="flex-wrap">
            <DialogClose asChild>
              <Button className={target}>Cancel</Button>
            </DialogClose>
            <DialogClose asChild>
              <Button className={target} variant="danger" onClick={() => setCleared(true)}>
                Confirm clear approval
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
      {cleared ? <p role="status">Repository approval cleared.</p> : null}
    </Dialog>
  );
}

function Review({ state }: { state: ReviewState }) {
  const [refreshed, setRefreshed] = useState(false);
  const current = refreshed && state === 'stale' ? 'ready' : state;
  if (current === 'denied') return <EmptyState title="Only the host owner can review this change" />;
  const canApprove = current === 'ready' || current === 'overlap' || current === 'clear' || current === 'clear-overlap';
  return (
    <Panel className="grid gap-4 p-4">
      <div>
        <h2 className="font-semibold text-po-hi">Review on Studio Mac</h2>
        <p className="break-all text-po-dim">
          Platform · <code>ws_platform_01</code> · <code>/repos/platform</code>
        </p>
      </div>
      {current === 'stale' ? (
        <p role="status" className="text-po-yellow">
          The reviewed outcome changed. Refresh before submitting.
        </p>
      ) : null}
      {current === 'unavailable' ? (
        <p className="text-po-yellow">Docs is unavailable. Approval is paused until it can be reached.</p>
      ) : null}
      {current === 'unresolved' ? (
        <p className="text-po-red">The repository names a workspace that has not been added: Mobile.</p>
      ) : null}
      {current !== 'unresolved' ? (
        <ul className="grid gap-2 break-words text-po-dim">
          <li>
            Retained · <code>ws_build_01</code> · Reports to Platform
          </li>
          <li>
            Added · <code>ws_docs_02</code> ·{' '}
            {current === 'overlap'
              ? 'Reporting pauses because Core also claims Docs. Home does not take over.'
              : current === 'unavailable'
                ? 'Unavailable'
                : 'Reports to Platform'}
          </li>
          <li>
            Removed · <code>{current === 'clear-overlap' ? 'ws_shared_04' : 'ws_legacy_03'}</code> ·{' '}
            {current === 'clear-overlap' ? 'Reports to Core' : 'Reports to Home'}
          </li>
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button className={target} variant="primary" disabled={!canApprove}>
          Approve these 2 workspaces
        </Button>
        {current === 'stale' || current === 'unavailable' ? (
          <Button className={target} onClick={() => setRefreshed(true)}>
            {current === 'stale' ? 'Refresh diff' : 'Refresh'}
          </Button>
        ) : null}
        {current !== 'stale' ? (
          <ClearDialog
            overlap={current === 'clear-overlap'}
            open={current === 'clear' || current === 'clear-overlap'}
          />
        ) : null}
      </div>
    </Panel>
  );
}

function Inventory({ id, variant }: { id: string; variant?: 'suspended' | 'dormant' | 'sandboxed' }) {
  const [retry, setRetry] = useState(false);
  if (id === 'laptop')
    return (
      <Panel className="grid gap-2 p-4">
        <h2 className="font-semibold">Work Laptop</h2>
        <p role="status" className="text-po-dim">
          Work Laptop is offline{retry ? ' after retrying.' : '.'}
        </p>
        <Button className={target} onClick={() => setRetry(true)}>
          Retry host
        </Button>
      </Panel>
    );
  if (id === 'cloud')
    return (
      <Panel className="grid gap-2 p-4">
        <h2 className="font-semibold">Po Cloud</h2>
        <p className="text-po-dim">Repository reporting is not available on this host.</p>
        <a href="#cloud-workspace" className="flex min-h-11 items-center text-po-blue focus-visible:ring-2">
          Cloud workspace
        </a>
        <p id="cloud-workspace" className="pl-4 text-po-dim">
          Cloud session
        </p>
      </Panel>
    );
  return (
    <Panel className="p-4">
      <h2 className="font-semibold">Studio Mac</h2>
      <p className="mt-2 text-po-dim">Home coordinator: Morgan · Live</p>
      <Accordion type="multiple" defaultValue={['build']} className="mt-3 pl-3">
        <AccordionItem value="build">
          <AccordionTrigger className={target}>Build</AccordionTrigger>
          <AccordionContent className="pl-4">
            <p className="text-po-dim">
              {variant === 'suspended'
                ? 'Reporting to Platform is paused. Home has not taken over.'
                : variant === 'sandboxed'
                  ? 'Sandboxed. Repository reporting does not apply.'
                  : 'Reports to Platform'}
            </p>
            <p className="mt-2 text-po-dim">
              Coordinator seat: {variant === 'dormant' ? 'Rowan · Dormant' : 'Rowan · Live'}
            </p>
            <ul className="mt-2 list-disc pl-5">
              <li>Build runner</li>
            </ul>
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="platform">
          <AccordionTrigger className={target}>Platform</AccordionTrigger>
          <AccordionContent className="pl-4">
            <p className="text-po-dim">Reports to Home</p>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </Panel>
  );
}

function Chart({ variant, partial = false }: { variant?: 'suspended' | 'dormant' | 'sandboxed'; partial?: boolean }) {
  const [scope, setScope] = useState('all');
  const tab = (id: string, label: string) => (
    <TabsTrigger key={id} value={id} className={target}>
      {label}
    </TabsTrigger>
  );
  return (
    <Tabs value={scope} onValueChange={setScope}>
      <TabsList aria-label="Filter by host" className="flex-wrap">
        {tab('all', 'All hosts')}
        {computers.map(({ id, name }) => tab(id, name))}
      </TabsList>
      <p aria-live="polite" className="my-2 text-po-dim">
        {scope === 'all' ? 'Showing all hosts' : `Showing ${computers.find(({ id }) => id === scope)?.name}`}
      </p>
      {partial && scope === 'all' ? <p className="mb-2 text-po-yellow">Some hosts could not be checked.</p> : null}
      <TabsContent value="all" className="grid gap-3">
        {computers.map(({ id }) => (
          <Inventory key={id} id={id} variant={variant} />
        ))}
      </TabsContent>
      {computers.map(({ id }) => (
        <TabsContent key={id} value={id}>
          <Inventory id={id} variant={variant} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

function frame(content: React.ReactNode) {
  return (
    <main className="mx-auto grid min-h-screen w-full max-w-[768px] content-start gap-4 bg-po-bg p-4 text-po-hi">
      <h1 className="text-xl font-semibold">Organization chart</h1>
      {content}
    </main>
  );
}
const review = (state: ReviewState) => ({ render: () => frame(<Review state={state} />) });
export const Playground = { render: () => frame(<Chart />) };
export const Light = Playground;
export const Dark = { render: () => <Nord>{frame(<Chart />)}</Nord> };
export const Narrow = { ...Playground, parameters: { viewport: { width: 390, height: 844 } } };
export const Empty = {
  render: () => frame(<EmptyState title="No hosts connected" description="Connected computers appear here." />),
};
export const Loading = { render: () => frame(<LoadingState label="Loading organization chart" />) };
export const Error = { render: () => frame(<EmptyState tone="error" title="Could not load the organization chart" />) };
export const PartialHostCoverage = { render: () => frame(<Chart partial />) };
export const KeyboardHostFilter = Playground;
export const ReadyToApproveWithClearTrigger = review('ready');
export const ApproveCompetingClaimPause = review('overlap');
export const ResolvedMemberUnavailable = review('unavailable');
export const UnresolvedDeclaration = review('unresolved');
export const ProposalChanged412 = review('stale');
export const ClearConfirmSameFixture = review('clear');
export const ClearConfirmSameFixtureDark = {
  render: () => <Nord>{frame(<Review state="clear" />)}</Nord>,
};

function Nord({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute(THEME_ATTRIBUTE);
    const theme = builtinTheme('po-nord-dark');
    if (theme === undefined) return;
    applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute(THEME_ATTRIBUTE);
      else root.setAttribute(THEME_ATTRIBUTE, previousName);
    };
  }, []);
  return children;
}
export const ClearConfirmOverlapping = review('clear-overlap');
export const Suspended = { render: () => frame(<Chart variant="suspended" />) };
export const DormantSeat = { render: () => frame(<Chart variant="dormant" />) };
export const Sandboxed = { render: () => frame(<Chart variant="sandboxed" />) };
export const OwnerDenied = review('denied');
export const BotFocusedDefault = {
  tags: ['mockup'],
  render: () =>
    frame(
      <div className="grid gap-3">
        <p className="text-sm text-po-dim">
          Default deep-link view focuses on assistants and coordinator seats. Ordinary sessions stay hidden until
          toggled on.
        </p>
        <Chart />
      </div>,
    ),
};

export const DecisionBoundariesAndNominee = {
  render: () =>
    frame(
      <Panel className="grid gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-po-hi">Platform · Delegation authority</h2>
            <p className="text-sm text-po-dim">Coordinator seat: Platform lead · Live</p>
          </div>
          <span className="rounded-md border border-po-border bg-po-bg px-2 py-0.5 text-xs font-medium text-po-hi">
            Delegation authority
          </span>
        </div>
        <div className="grid gap-1 rounded border border-po-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-po-hi">Decision boundary</span>
            <span className="text-xs text-po-dim">Set by member coordinator</span>
          </div>
          <p className="text-po-dim">
            Approve routine dependency updates and CI retries inside Platform. Escalate production key rotations or
            cross-repo schema changes to the owner.
          </p>
        </div>
        <div className="grid gap-1 rounded border border-po-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-po-hi">API · Decision boundary</span>
            <span className="text-xs text-po-dim">Set by owner</span>
          </div>
          <p className="text-po-dim">
            Handle bug fixes and backwards-compatible endpoints. Ask Platform coordinator before changing shared auth
            middleware.
          </p>
        </div>
      </Panel>,
    ),
};

// ---------------------------------------------------------------------------------------------------------
// S3 targets: the Assistant Hierarchy Canvas and Decision Control Inspector, rendered from source components.

type CanvasCoverage = 'live' | 'stale' | 'offline';

const boundaryText =
  'Approve routine dependency updates and CI retries inside Platform.\nEscalate production key rotations or cross-repo schema changes to the owner.';

function canvasHost({
  coverage = 'live',
  paused = false,
}: { coverage?: CanvasCoverage; paused?: boolean } = {}): OrgChartHost {
  const coordination: WorkspaceCoordination = {
    revision: 7,
    homeSeat: { status: 'live', sessionId: 's-home', name: 'Morgan' },
    workspaces: [
      {
        id: 'platform',
        name: 'Platform',
        available: true,
        seat: { status: 'live', sessionId: 's-platform', name: 'Rowan' },
        reporting: { status: 'implicit-home' },
        decisionBoundary: boundaryText,
        decisionBoundaryAuthor: { kind: 'owner' },
        decisionBoundaryToken: 'tok-platform',
        delegationAuthority: {
          workspaceId: 'api',
          status: 'active',
          epoch: 1,
          coordinationRevision: 7,
          eligibleWorkspaceIds: ['api', 'build'],
        },
      },
      {
        id: 'build',
        name: 'Build',
        available: true,
        seat: { status: 'dormant', sessionId: 's-build', name: 'Juno' },
        reporting: { status: 'approved', coordinatorWorkspaceId: 'platform' },
        decisionBoundary: 'Retry flaky CI jobs twice before asking Platform.',
        decisionBoundaryAuthor: { kind: 'member', sessionId: 's-platform' },
        decisionBoundaryToken: 'tok-build',
      },
      {
        id: 'api',
        name: 'API',
        available: true,
        seat: { status: 'live', sessionId: 's-api', name: 'Kai' },
        reporting: { status: 'approved', coordinatorWorkspaceId: 'platform' },
        decisionBoundaryToken: 'tok-api',
      },
      {
        id: 'mobile',
        name: 'Mobile',
        available: true,
        seat: { status: 'live', sessionId: 's-mobile', name: 'Ines' },
        reporting: paused ? { status: 'suspended', coordinatorWorkspaceId: 'platform' } : { status: 'implicit-home' },
      },
      {
        id: 'sandbox',
        name: 'Experiments',
        available: true,
        seat: { status: 'unassigned' },
        reporting: { status: 'sandboxed' },
      },
    ],
    reviews: paused
      ? [
          {
            coordinatorWorkspaceId: 'platform',
            root: '/repos/platform',
            pinnedMemberIds: ['build', 'api'],
            proposedMemberIds: ['build', 'api', 'mobile'],
            unavailableWorkspaceIds: [],
            approvePreview: [],
            clearPreview: [],
            permittedActions: { approve: true, clear: true },
            reviewToken: 'rev-1',
          },
        ]
      : [],
  };
  return {
    id: 'studio',
    name: 'Studio Mac',
    coverage,
    coordination,
    workspaces: coordination.workspaces.map(({ id, name }) => ({ id, ...(name === undefined ? {} : { name }) })),
    sessions: [
      { id: 's-qa', workspaceId: 'build', name: 'qa-watch', assistant: true },
      { id: 's-release', workspaceId: 'build', name: 'release-notes', assistant: true, dormant: true },
      { id: 's-schema', workspaceId: 'api', name: 'schema-guard', assistant: true },
    ],
  };
}

const node = {
  home: 'host:studio:home',
  platform: 'ws:studio:platform',
  build: 'ws:studio:build',
  mobile: 'ws:studio:mobile',
};

interface CanvasStoryProps {
  coverage?: CanvasCoverage;
  paused?: boolean;
  selection?: OrgCanvasSelection;
  clearConfirmOpen?: boolean;
  conflict?: boolean;
  cleared?: { canUndo: boolean };
}

function CanvasStory({
  coverage = 'live',
  paused = false,
  selection: initial,
  clearConfirmOpen,
  conflict,
  cleared,
}: CanvasStoryProps) {
  const t = useT();
  const host = canvasHost({ coverage, paused });
  // Offline keeps drawing the last confirmed topology, dimmed.
  const graph = orgChartGraph([{ ...host, coverage: coverage === 'offline' ? 'stale' : coverage }]);
  const [selection, setSelection] = useState<OrgCanvasSelection | undefined>(initial);
  const [view, setView] = useState<'canvas' | 'list'>('canvas');
  const model = selection === undefined ? undefined : inspectorModel(graph, [host], selection, t);
  return (
    <CanvasFrame coverage={coverage} view={view} onView={setView}>
      <OrgChartWorkbench
        canvas={
          <OrgChartCanvas
            graph={graph}
            dimmed={coverage !== 'live'}
            onSelect={(next) => setSelection(next ?? undefined)}
            {...(selection === undefined ? {} : { selection })}
          />
        }
        inspector={
          model === undefined ? undefined : (
            <AssistantDecisionInspector
              key={selection === undefined ? '' : peerId(selection)}
              {...model}
              {...(clearConfirmOpen ? { clearConfirmOpen } : {})}
              {...(conflict ? { conflictHost: host.name } : {})}
              {...(cleared ? { cleared } : {})}
              onClose={() => setSelection(undefined)}
              onSelectPeer={(id) => setSelection(parsePeerId(id))}
              onOpenSession={() => undefined}
              onOpenWorkspace={() => undefined}
              onWake={() => undefined}
              onOpenReview={() => undefined}
              onJumpToCoordinator={() =>
                setSelection(selection === undefined ? undefined : { nodeId: selection.nodeId })
              }
            />
          )
        }
        {...(model === undefined ? {} : { inspectorTitle: model.subject.name })}
        onCloseInspector={() => setSelection(undefined)}
      />
    </CanvasFrame>
  );
}

function CanvasFrame({
  coverage = 'live',
  view = 'canvas',
  onView,
  children,
}: {
  coverage?: CanvasCoverage;
  view?: 'canvas' | 'list';
  onView?: (view: 'canvas' | 'list') => void;
  children: ReactNode;
}) {
  const page = (
    <main className="grid min-h-screen w-screen max-w-full min-w-0 content-start gap-3 bg-po-bg p-4 text-po-hi">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Organization chart</h1>
        <div role="group" aria-label="View" className="flex rounded-md border border-po-border p-0.5">
          {(['canvas', 'list'] as const).map((mode) => (
            <Button
              key={mode}
              size="sm"
              variant={view === mode ? 'subtle' : 'ghost'}
              aria-pressed={view === mode}
              className={target + (view === mode ? ' text-po-hi' : '')}
              onClick={() => onView?.(mode)}
            >
              {mode === 'canvas' ? 'Canvas' : 'List'}
            </Button>
          ))}
        </div>
      </div>
      <Tabs defaultValue="studio">
        <TabsList aria-label="Filter by host" className="flex-wrap">
          <TabsTrigger value="all" className={target}>
            All hosts
          </TabsTrigger>
          <TabsTrigger value="studio" className={target}>
            Studio Mac
          </TabsTrigger>
        </TabsList>
      </Tabs>
      {coverage !== 'live' ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-hi"
        >
          <span>
            {coverage === 'stale'
              ? 'Studio Mac has not confirmed changes for 4 minutes. Showing the last confirmed hierarchy.'
              : 'Studio Mac is offline. Showing the last confirmed hierarchy.'}
          </span>
          <Button size="sm" className={target + ' text-po-hi'}>
            Retry host
          </Button>
        </div>
      ) : null}
      {children}
    </main>
  );
  return page;
}

const narrow = { viewport: { width: 390, height: 844 } };
export const Canvas = { render: () => <CanvasStory /> };
export const CanvasSelectedCoordinator = { render: () => <CanvasStory selection={{ nodeId: node.platform }} /> };
export const CanvasSelectedMember = {
  render: () => <CanvasStory selection={{ nodeId: node.build, sessionId: 's-qa' }} />,
};
export const CanvasPaused = { render: () => <CanvasStory paused selection={{ nodeId: node.platform }} /> };
export const CanvasStale = { render: () => <CanvasStory coverage="stale" selection={{ nodeId: node.platform }} /> };
export const CanvasOffline = { render: () => <CanvasStory coverage="offline" selection={{ nodeId: node.build }} /> };
export const CanvasDenied = {
  render: () => (
    <CanvasFrame>
      <EmptyState
        title="Only the host owner can see this organization"
        description="Ask the owner of Studio Mac to share it, or switch to a host you own."
        action={{ label: 'Retry', onAction: () => undefined }}
      />
    </CanvasFrame>
  ),
};
export const CanvasEmpty = {
  render: () => (
    <CanvasFrame>
      <EmptyState
        title="No assistants on Studio Mac yet"
        description="Assistants are persistent sessions with a role in a workspace. Create one from a profile to see how it reports to Home."
      />
    </CanvasFrame>
  ),
};
export const CanvasNarrow390 = {
  parameters: narrow,
  render: () => <CanvasStory selection={{ nodeId: node.build, sessionId: 's-qa' }} />,
};
export const ClearConfirm = { render: () => <CanvasStory selection={{ nodeId: node.platform }} clearConfirmOpen /> };
export const Conflict409 = { render: () => <CanvasStory selection={{ nodeId: node.platform }} conflict /> };
export const ClearedUndo = {
  render: () => <CanvasStory selection={{ nodeId: node.platform }} cleared={{ canUndo: true }} />,
};
export const ClearedUndoNeedsRefresh = {
  render: () => <CanvasStory selection={{ nodeId: node.platform }} cleared={{ canUndo: false }} />,
};

// The renderer pins the light scheme, so each S3 target also has a po-nord-dark twin.
const dark = (story: { render: () => ReactNode; parameters?: object }) => ({
  ...story,
  render: () => <Nord>{story.render()}</Nord>,
});
export const CanvasDark = dark(Canvas);
export const CanvasSelectedCoordinatorDark = dark(CanvasSelectedCoordinator);
export const CanvasSelectedMemberDark = dark(CanvasSelectedMember);
export const CanvasPausedDark = dark(CanvasPaused);
export const CanvasStaleDark = dark(CanvasStale);
export const CanvasOfflineDark = dark(CanvasOffline);
export const CanvasDeniedDark = dark(CanvasDenied);
export const CanvasEmptyDark = dark(CanvasEmpty);
export const CanvasNarrow390Dark = dark(CanvasNarrow390);
export const ClearConfirmDark = dark(ClearConfirm);
export const Conflict409Dark = dark(Conflict409);
export const ClearedUndoDark = dark(ClearedUndo);
export const ClearedUndoNeedsRefreshDark = dark(ClearedUndoNeedsRefresh);
