import { PO_CLOUD_HOST_ID, useT } from '@agimon-ai/po-core/web';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Button,
  EmptyState,
  LoadingState,
  Panel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@agimon-ai/po-web-components';
import { Link, useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { useChartReturnFocus } from '../../components/OrganizationChartLink';
import { defaultHostId, qualifyHostId } from '../../lib/hostIdentity';
import { reviveSession } from '../../lib/hubApi';
import type { OrganizationChartSearch as ChartSearch } from '../../lib/orgChartDestination';
import { orgChartGraph, urlSelection, selectionSearch } from '../../lib/orgChartGraph';
import { coordinatorSeatText, projectOrgChart } from '../../lib/orgChartModel';
import { webPluginCompositionStore, webPluginMountState } from '../../lib/pluginCompositions';
import { HOST_SLOTS, hostSlotFills } from '../../lib/pluginRegistry';
import { reportingPeople, reportingTree } from '../../lib/reportingTree';
import {
  coordinationHostId,
  LOCAL_CHART_HOST,
  refreshCoordination,
  submitDecisionBoundary,
  submitDelegationAuthority,
  useCoordinationHosts,
} from '../../stores/coordinationStore';
import { announceStatusToast } from '../../stores/inAppNoticeStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { useSessionAvatars } from '../../stores/useSessionAvatars';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';
import { AssistantDecisionInspector } from './AssistantDecisionInspector';
import { CoordinationReviewDialog } from './CoordinationReviewDialog';
import { OrgChartCanvas, type OrgCanvasSelection } from './OrgChartCanvas';
import { inspectorModel, parsePeerId, peerId } from './orgChartInspectorModel';
import { OrgChartWorkbench } from './OrgChartWorkbench';
import { ReportingLines } from './ReportingLines';

type Host = ReturnType<typeof projectOrgChart>['hosts'][number];
interface OrgChartViewProps {
  openActionTarget?: import('@agimon-ai/po-core/web').WebPluginSlotProps['openActionTarget'];
  hosts?: readonly { id: string; name: string }[];
  hostId?: string;
  sessionIds: readonly string[];
  search: ChartSearch;
  onSearchChange: (search: ChartSearch) => void;
  /** Show positions only. Without any, offer this step instead of the workspace canvas. */
  onSetUp?: () => void;
}
const target = 'min-h-11 min-w-11 motion-reduce:transition-none';
const link = 'inline-flex min-h-11 items-center break-all text-po-blue focus-visible:ring-2';

function inventoryId(host: string, id: string): string {
  const hostId = coordinationHostId(host);
  return hostId === undefined ? id : qualifyHostId(hostId, id);
}

const NOMINEE_NONE_VALUE = '__none__';

function DecisionBoundaryEditor({
  hostId,
  workspace,
  editable,
}: {
  hostId: string;
  workspace: Host['workspaces'][number];
  editable: boolean;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(workspace.decisionBoundary ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const authorLabel =
    workspace.decisionBoundaryAuthor?.kind === 'owner'
      ? t('webDashboard.orgChart.boundaryAuthorOwner', 'Set by owner')
      : workspace.decisionBoundaryAuthor?.kind === 'member'
        ? t('webDashboard.orgChart.boundaryAuthorMember', 'Set by member coordinator')
        : undefined;

  const canEdit = editable && workspace.decisionBoundaryToken !== undefined;

  const save = async (next: string | null) => {
    if (!workspace.decisionBoundaryToken || busy) return;
    setBusy(true);
    setError(undefined);
    const result = await submitDecisionBoundary(hostId, workspace.id, workspace.decisionBoundaryToken, next);
    setBusy(false);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setEditing(false);
  };

  return (
    <div className="mt-2 grid gap-1.5 border-t border-po-border pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-po-hi">
          {t('webDashboard.orgChart.decisionBoundary', 'Decision boundary')}
        </p>
        {authorLabel ? <span className="text-xs text-po-dim">{authorLabel}</span> : null}
      </div>
      {editing ? (
        <div className="grid gap-2">
          <Textarea
            rows={3}
            maxLength={2000}
            disabled={busy}
            value={draft}
            aria-label={t('webDashboard.orgChart.decisionBoundary', 'Decision boundary')}
            placeholder={t(
              'webDashboard.orgChart.decisionBoundaryPlaceholder',
              'Describe what this workspace can decide autonomously vs escalate to its supervisor.',
            )}
            onChange={(event) => setDraft(event.target.value)}
          />
          {error ? (
            <p role="alert" className="text-xs text-po-red">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void save(draft.trim() || null)}>
              {t('webDashboard.orgChart.saveBoundary', 'Save boundary')}
            </Button>
            {workspace.decisionBoundary ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void save(null)}>
                {t('webDashboard.orgChart.clearBoundary', 'Clear')}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setDraft(workspace.decisionBoundary ?? '');
                setError(undefined);
                setEditing(false);
              }}
            >
              {t('webDashboard.orgChart.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid gap-1.5">
          <p className="whitespace-pre-wrap text-sm text-po-dim">
            {workspace.decisionBoundary ??
              t('webDashboard.orgChart.noDecisionBoundary', 'No decision boundary set yet.')}
          </p>
          {error ? (
            <p role="alert" className="text-xs text-po-red">
              {error}
            </p>
          ) : null}
          {canEdit ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setDraft(workspace.decisionBoundary ?? '');
                  setError(undefined);
                  setEditing(true);
                }}
              >
                {workspace.decisionBoundary
                  ? t('webDashboard.orgChart.editBoundary', 'Edit boundary')
                  : t('webDashboard.orgChart.setBoundary', 'Set boundary')}
              </Button>
              {workspace.decisionBoundary ? (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(null)}>
                  {t('webDashboard.orgChart.clearBoundary', 'Clear')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function DelegationAuthorityPicker({
  hostId,
  workspace,
  workspaceLabels,
  editable,
}: {
  hostId: string;
  workspace: Host['workspaces'][number];
  workspaceLabels: ReadonlyMap<string, string>;
  editable: boolean;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const authority = workspace.delegationAuthority;
  if (!authority) return null;

  const currentValue = authority.workspaceId ?? NOMINEE_NONE_VALUE;
  const canEdit = editable && authority.reviewToken !== undefined;
  const options = authority.eligibleWorkspaceIds.includes(currentValue)
    ? authority.eligibleWorkspaceIds
    : authority.workspaceId
      ? [authority.workspaceId, ...authority.eligibleWorkspaceIds]
      : authority.eligibleWorkspaceIds;

  const handleChange = async (value: string) => {
    if (!authority.reviewToken || busy) return;
    const nextNominee = value === NOMINEE_NONE_VALUE ? null : value;
    if (nextNominee === authority.workspaceId) return;
    setBusy(true);
    setError(undefined);
    const result = await submitDelegationAuthority(hostId, workspace.id, authority.reviewToken, nextNominee);
    setBusy(false);
    if ('error' in result) setError(result.error);
    else announceStatusToast(t('webDashboard.orgChart.view.delegationSaved', 'Delegation authority updated'));
  };

  return (
    <div className="mt-2 grid gap-1.5 border-t border-po-border pt-2">
      <p className="text-xs font-medium text-po-hi">
        {t('webDashboard.orgChart.delegationAuthority', 'Delegation authority')}
      </p>
      <p className="text-xs text-po-dim">
        {t(
          'webDashboard.orgChart.delegationAuthorityHelp',
          'At most one workspace in this chart can request optional owner escalations.',
        )}
      </p>
      <Select value={currentValue} disabled={!canEdit || busy} onValueChange={(value) => void handleChange(value)}>
        <SelectTrigger aria-label={t('webDashboard.orgChart.delegationAuthority', 'Delegation authority')}>
          <SelectValue>
            {authority.workspaceId === null
              ? t('webDashboard.orgChart.delegationAuthorityNone', 'None')
              : (workspaceLabels.get(authority.workspaceId) ?? authority.workspaceId)}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NOMINEE_NONE_VALUE}>
            {t('webDashboard.orgChart.delegationAuthorityNone', 'None')}
          </SelectItem>
          {options.map((candidateId) => (
            <SelectItem key={candidateId} value={candidateId}>
              {workspaceLabels.get(candidateId) ?? candidateId}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {authority.status === 'unavailable' ? (
        <p role="status" className="text-xs text-po-yellow">
          {t(
            'webDashboard.orgChart.delegationAuthorityUnavailable',
            'Nominated seat is unavailable or unassigned. Escalation is paused until a coordinator occupies this seat.',
          )}
        </p>
      ) : authority.status === 'suspended' ? (
        <p role="status" className="text-xs text-po-yellow">
          {t(
            'webDashboard.orgChart.delegationAuthoritySuspended',
            'Nominated seat reporting is suspended. Escalation is paused until reporting is restored.',
          )}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-po-red">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function WorkspaceLink({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const { ref, remember } = useChartReturnFocus(`workspace:${workspaceId}`);
  return (
    <Link ref={ref} onClick={remember} className={link} to="/workspace/$workspaceId" params={{ workspaceId }}>
      {t('webDashboard.orgChart.openWorkspace', 'Open workspace')}
    </Link>
  );
}

function SessionLink({
  sessionId,
  name,
  dormant,
  selected,
}: {
  sessionId: string;
  name: string;
  dormant?: boolean;
  selected: boolean;
}) {
  const t = useT();
  const { ref, remember } = useChartReturnFocus(`session:${sessionId}`);
  return (
    <Link
      ref={ref}
      onClick={remember}
      className={link}
      aria-current={selected ? 'true' : undefined}
      to="/session/$sessionId"
      params={{ sessionId }}
    >
      {name}
      {dormant ? ` · ${t('webDashboard.orgChart.dormant', 'Dormant')}` : ''}
    </Link>
  );
}

function Inventory({
  host,
  search,
  busy,
  onSearchChange,
}: {
  host: Host;
  search: ChartSearch;
  busy?: boolean;
  onSearchChange: OrgChartViewProps['onSearchChange'];
}) {
  const t = useT();
  const { id, name, coverage, workspaces, homeSeat, reviews } = host;
  useWebPluginRegistry();
  const hostMountReady = useStore(
    webPluginCompositionStore,
    (state) => webPluginMountState({ scope: 'host' }, state).phase === 'ready',
  );
  // Point "Inspect in Brain" to an authorized session's Peers Brain view rather than generic Host Brain.
  const liveWorkspaceSeat = workspaces.find((workspace) => workspace.seat?.status === 'live')?.seat;
  const authorizedBrainSessionId =
    homeSeat?.status === 'live'
      ? homeSeat.sessionId
      : liveWorkspaceSeat?.status === 'live'
        ? liveWorkspaceSeat.sessionId
        : undefined;
  const canInspectBrain =
    coordinationHostId(id) === undefined &&
    coverage === 'live' &&
    hostMountReady &&
    authorizedBrainSessionId !== undefined &&
    hostSlotFills(HOST_SLOTS.page).some((fill) => fill.id === 'brain' && fill.component !== undefined);
  const coverageText = {
    live: '',
    loading: '',
    offline: t('webDashboard.orgChart.offline', '{name} is offline.', { name }),
    stale: t('webDashboard.orgChart.stale', 'Showing last confirmed topology. Refresh before reviewing a change.'),
    unsupported: t('webDashboard.orgChart.unsupported', 'Repository reporting is not available on this host.'),
    denied: t('webDashboard.orgChart.denied', 'You do not have access to repository reporting on this host.'),
    error: t('webDashboard.orgChart.error', 'Could not load repository reporting.'),
  }[coverage];
  const retry = coverage === 'offline' || coverage === 'stale' || coverage === 'error' || coverage === 'denied';
  const requestedReview = search.host === id ? search.review : undefined;
  return (
    <section className="grid gap-3">
      <Panel className="grid gap-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{name}</h2>
          {canInspectBrain && authorizedBrainSessionId !== undefined ? (
            <Link
              className={link}
              to="/session/$sessionId"
              params={{ sessionId: authorizedBrainSessionId }}
              search={{ tab: 'brain', graph: 'peers' }}
            >
              {t('webDashboard.orgChart.inspectInBrain', 'Inspect in Brain')}
            </Link>
          ) : null}
        </div>
        {requestedReview === undefined && search.host === id && !canInspectBrain ? (
          <p className="text-po-dim">
            {authorizedBrainSessionId === undefined
              ? t(
                  'webDashboard.orgChart.brainSessionUnavailable',
                  'No authorized live session is available on this host to open Peers Brain.',
                )
              : t('webDashboard.orgChart.brainUnavailable', 'Peers Brain is not available on this connection.')}
          </p>
        ) : null}
        {coverage === 'loading' ? (
          <LoadingState label={t('webDashboard.orgChart.loading', 'Loading organization chart')} />
        ) : null}
        {coverageText ? (
          <p role="status" className="text-po-dim">
            {coverageText}
          </p>
        ) : null}
        {retry ? (
          <Button className={target} loading={busy} disabled={busy} onClick={() => void refreshCoordination(id)}>
            {t('webDashboard.orgChart.retryHost', 'Retry host')}
          </Button>
        ) : null}
        {homeSeat ? (
          <p className="text-po-dim">
            {t('webDashboard.orgChart.homeSeat', 'Home coordinator: {seat}', { seat: coordinatorSeatText(homeSeat) })}
          </p>
        ) : null}
        {workspaces.length > 0 ? (
          <Accordion
            type="multiple"
            className="pl-3"
            value={search.expanded ?? workspaces.filter(({ selected }) => selected).map(({ key }) => key)}
            onValueChange={(values) => {
              const owned = new Set(workspaces.map(({ key }) => key));
              onSearchChange({
                ...search,
                expanded: [...(search.expanded ?? []).filter((key) => !owned.has(key)), ...values],
              });
            }}
          >
            {workspaces.map((workspace) => (
              <AccordionItem key={workspace.key} value={workspace.key}>
                <AccordionTrigger className={target} aria-current={workspace.selected ? 'true' : undefined}>
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{workspace.name ?? workspace.id}</span>
                    {workspace.isDelegationAuthorityNominee ? (
                      <Badge size="xs">{t('webDashboard.orgChart.delegationAuthority', 'Delegation authority')}</Badge>
                    ) : null}
                  </span>
                </AccordionTrigger>
                <AccordionContent className="pl-4">
                  {workspace.reporting ? <p className="text-po-dim">{workspace.reporting}</p> : null}
                  {workspace.seat ? (
                    <p className="mt-2 text-po-dim">
                      {t('webDashboard.orgChart.workspaceSeat', 'Coordinator seat: {seat}', {
                        seat: coordinatorSeatText(workspace.seat),
                      })}
                    </p>
                  ) : null}
                  {workspace.declarationError ? (
                    <p className="break-words text-po-yellow">{workspace.declarationError}</p>
                  ) : null}
                  <DecisionBoundaryEditor hostId={id} workspace={workspace} editable={coverage === 'live'} />
                  <DelegationAuthorityPicker
                    hostId={id}
                    workspace={workspace}
                    workspaceLabels={new Map(workspaces.map((entry) => [entry.id, entry.name ?? entry.id]))}
                    editable={coverage === 'live'}
                  />
                  {workspace.sessionMissing ? (
                    <p role="status" className="text-po-dim">
                      {t('webDashboard.orgChart.sessionMissing', 'Session closed or is no longer visible.')}
                    </p>
                  ) : null}
                  {workspace.available !== false ? <WorkspaceLink workspaceId={inventoryId(id, workspace.id)} /> : null}
                  {reviews.some(({ coordinatorWorkspaceId }) => coordinatorWorkspaceId === workspace.id) &&
                  requestedReview !== workspace.id ? (
                    <Button
                      variant="ghost"
                      className={link}
                      onClick={() =>
                        onSearchChange({
                          host: id,
                          workspace: workspace.id,
                          review: workspace.id,
                          expanded: [workspace.key],
                          view: 'list',
                        })
                      }
                    >
                      {t('webDashboard.orgChart.reviewOn', 'Review change on {name}', { name })}
                    </Button>
                  ) : null}
                  {workspace.sessions.length ? (
                    <ul className="list-disc pl-5">
                      {workspace.sessions.map((session) => (
                        <li key={session.id}>
                          <SessionLink
                            sessionId={inventoryId(id, session.id)}
                            name={session.name}
                            dormant={session.dormant}
                            selected={session.selected}
                          />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        ) : coverage === 'live' || coverage === 'unsupported' ? (
          <EmptyState title={t('webDashboard.orgChart.noWorkspaces', 'No visible workspaces')} />
        ) : null}
      </Panel>
      {requestedReview ? (
        <CoordinationReviewDialog
          key={`${id}:${requestedReview}`}
          host={host}
          workspace={requestedReview}
          review={host.review}
          label={workspaces.find(({ id }) => id === requestedReview)?.name}
          busy={busy}
          writable={coverage === 'live' && id !== PO_CLOUD_HOST_ID}
        />
      ) : null}
    </section>
  );
}

type ChartHost = ReturnType<typeof useCoordinationHosts>[number];
type SeatPick = OrgCanvasSelection | null;

const selectionKey = (selection?: OrgCanvasSelection) => (selection === undefined ? '' : peerId(selection));

interface SeatOutcome {
  key: string;
  conflict?: boolean;
  error?: string;
  cleared?: { previous: string; refreshed: boolean };
}

function CanvasMode({
  hosts,
  scope,
  search,
  sessionIds,
  onSearchChange,
  openActionTarget,
  onSetUp,
}: Pick<OrgChartViewProps, 'sessionIds' | 'search' | 'onSearchChange' | 'onSetUp' | 'openActionTarget'> & {
  hosts: readonly ChartHost[];
  scope: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const graph = orgChartGraph(hosts, { host: scope });
  /** The explicit chart wins. Without one, the workspace structure is all there is to draw. */
  const tree = reportingTree(hosts, scope);
  const sessions = useStore(sessionsStore, (state) => state.byId);
  const visibleIds = [
    ...new Set([
      ...graph.nodes.flatMap(({ data }) => [
        ...(data.seat && 'sessionId' in data.seat ? [data.seat.sessionId] : []),
        ...data.members.map((member) => member.sessionId),
      ]),
      ...reportingPeople(tree?.roots ?? []).flatMap(({ sessionId }) => sessionId ?? []),
    ]),
  ];
  const avatars = useSessionAvatars(
    visibleIds.map((id) => inventoryId(scope, id)),
    sessions,
  );
  const imageFor = (id: string) => avatars[inventoryId(scope, id)];
  // An unassigned Home seat has no session to put in the URL, so it is held here until the URL moves on.
  const [homePick, setHomePick] = useState<{ selection: OrgCanvasSelection; url: string }>();
  const urlKey = JSON.stringify([search.host, search.workspace, search.session]);
  const fromUrl = urlSelection(graph, search);
  const selection = fromUrl ?? (homePick?.url === urlKey ? homePick.selection : undefined);
  const key = selectionKey(selection);
  const model = selection === undefined ? undefined : inspectorModel(graph, hosts, selection, t, imageFor, tree);
  const missing = search.session !== undefined && model === undefined && hosts.some((host) => host.coverage === 'live');
  const [centerOn, setCenterOn] = useState<{ x: number; y: number }>();
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<{ selection: SeatPick; pivot: boolean }>();
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<SeatOutcome>();
  const seat = outcome?.key === key ? outcome : undefined;

  const apply = (next: SeatPick, pivot: boolean) => {
    setDirty(false);
    setPending(undefined);
    setOutcome(undefined);
    if (pivot && next !== null) {
      const target = inspectorModel(graph, hosts, next, t, undefined, tree);
      if (target) setCenterOn(target.center);
    }
    const address = next === null ? {} : selectionSearch(graph, next);
    if (next !== null && address.host !== undefined && address.workspace === undefined && address.session === undefined)
      setHomePick({ selection: next, url: JSON.stringify([address.host, undefined, undefined]) });
    else setHomePick(undefined);
    onSearchChange({
      host: scope,
      ...address,
      ...(search.expanded === undefined ? {} : { expanded: search.expanded }),
      view: 'canvas',
    });
  };
  const select = (next: SeatPick, pivot = false) => {
    if (selectionKey(next ?? undefined) === key) return;
    if (dirty) setPending({ selection: next, pivot });
    else apply(next, pivot);
  };

  const host = model === undefined ? undefined : hosts.find(({ id }) => id === model.hostId);
  const write = async (text: string | null, token: string) => {
    if (model?.workspaceId === undefined) return undefined;
    setSaving(true);
    const result = await submitDecisionBoundary(model.hostId, model.workspaceId, token, text);
    setSaving(false);
    if ('error' in result) {
      setOutcome(result.status === 409 ? { key, conflict: true } : { key, error: result.error });
      return undefined;
    }
    return result;
  };
  const save = async (text: string) => {
    if (model?.boundaryToken === undefined) return;
    const result = await write(text.trim() || null, model.boundaryToken);
    if (result === undefined) return;
    setDirty(false);
    setOutcome(undefined);
    announceStatusToast(t('webDashboard.orgChart.view.saved', 'Decision boundary saved'));
  };
  const clear = async () => {
    const previous = model?.boundary.text;
    if (model?.boundaryToken === undefined || previous === undefined) return;
    const result = await write(null, model.boundaryToken);
    if (result === undefined) return;
    setDirty(false);
    setOutcome({ key, cleared: { previous, refreshed: result.refreshed } });
  };
  const undo = async () => {
    // The clear reread the topology, so the store now holds the token for the cleared revision.
    if (seat?.cleared === undefined || model?.boundaryToken === undefined) return;
    const result = await write(seat.cleared.previous, model.boundaryToken);
    if (result === undefined) return;
    setOutcome(undefined);
    announceStatusToast(t('webDashboard.orgChart.view.restored', 'Decision boundary restored'));
  };
  const refresh = async () => {
    if (model === undefined) return;
    await refreshCoordination(model.hostId);
    setOutcome((current) =>
      current?.cleared ? { key: current.key, cleared: { ...current.cleared, refreshed: true } } : undefined,
    );
  };

  const projected = model === undefined ? undefined : projectOrgChart(hosts, { host: model.hostId }).hosts[0];
  const workspace = projected?.workspaces.find(({ id }) => id === model?.workspaceId);
  const cloud = model?.hostId === PO_CLOUD_HOST_ID;
  const editable = host?.coverage === 'live' && !cloud;
  const showPicker = model?.subject.kind !== 'member' && workspace?.delegationAuthority !== undefined;
  const readOnlyReason =
    model?.readOnlyReason ??
    (cloud ? t('webDashboard.orgChart.view.cloudReadOnly', 'Po Cloud shows this topology read-only.') : undefined);
  const sessionAddress = model?.sessionId === undefined ? undefined : inventoryId(model.hostId, model.sessionId);

  const inspector =
    model === undefined ? undefined : (
      <>
        {pending ? (
          <div
            role="alert"
            className="mx-4 mt-4 grid gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm"
          >
            <p className="text-po-hi">
              {t('webDashboard.orgChart.view.unsavedDraft', 'You have unsaved decision boundary edits.')}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" className={target} onClick={() => setPending(undefined)}>
                {t('webDashboard.orgChart.view.keepEditing', 'Keep editing')}
              </Button>
              <Button
                size="sm"
                variant="danger-outline"
                className={target}
                onClick={() => apply(pending.selection, pending.pivot)}
              >
                {t('webDashboard.orgChart.view.discard', 'Discard')}
              </Button>
            </div>
          </div>
        ) : null}
        {seat?.error ? (
          <p role="alert" className="mx-4 mt-4 text-sm text-po-red">
            {seat.error}
          </p>
        ) : null}
        <AssistantDecisionInspector
          key={key}
          openActionTarget={openActionTarget}
          subject={model.subject}
          related={model.related}
          boundary={model.boundary}
          {...(model.pendingReview === undefined ? {} : { pendingReview: model.pendingReview })}
          {...(model.delegation === undefined || showPicker ? {} : { delegation: model.delegation })}
          {...(readOnlyReason === undefined ? {} : { readOnlyReason })}
          {...(seat?.conflict && host ? { conflictHost: host.name } : {})}
          {...(seat?.cleared
            ? { cleared: { canUndo: seat.cleared.refreshed && model.boundaryToken !== undefined } }
            : {})}
          saving={saving}
          onClose={() => select(null)}
          onSelectPeer={(id) => select(parsePeerId(id), true)}
          {...(sessionAddress === undefined
            ? {}
            : {
                onOpenSession: () =>
                  void navigate({ to: '/session/$sessionId', params: { sessionId: sessionAddress } }),
                ...(editable ? { onWake: () => void reviveSession(sessionAddress) } : {}),
              })}
          {...(model.workspaceId === undefined || workspace?.available === false
            ? {}
            : {
                onOpenWorkspace: () =>
                  void navigate({
                    to: '/workspace/$workspaceId',
                    params: { workspaceId: inventoryId(model.hostId, model.workspaceId ?? '') },
                  }),
              })}
          onOpenReview={() => onSearchChange({ ...search, review: model.workspaceId, view: 'canvas' })}
          {...(model.subject.kind === 'member' && selection
            ? { onJumpToCoordinator: () => select({ nodeId: selection.nodeId }, true) }
            : {})}
          onSave={(text) => void save(text)}
          onClear={() => void clear()}
          onUndo={() => void undo()}
          onRefresh={() => void refresh()}
          onDraftChange={setDirty}
        />
        {showPicker && workspace && projected ? (
          <div className="px-4 pb-4">
            <DelegationAuthorityPicker
              hostId={model.hostId}
              workspace={workspace}
              workspaceLabels={new Map(projected.workspaces.map((entry) => [entry.id, entry.name ?? entry.id]))}
              editable={editable}
            />
          </div>
        ) : null}
      </>
    );

  const notices = hosts.filter(({ coverage }) => coverage !== 'live' && coverage !== 'loading');
  const loading = hosts.some(({ coverage }) => coverage === 'loading');
  const reviewHost = search.review === undefined || search.host === undefined ? undefined : search.host;
  const reviewGroup =
    reviewHost === undefined ? undefined : projectOrgChart(hosts, { ...search, host: reviewHost }).hosts[0];
  return (
    <div className="grid min-w-0 gap-3">
      {notices.map(({ id, name, coverage, busy }) => (
        <div
          key={id}
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm text-po-hi"
        >
          <span>
            {coverage === 'offline'
              ? t('webDashboard.orgChart.offline', '{name} is offline.', { name })
              : coverage === 'stale'
                ? t(
                    'webDashboard.orgChart.stale',
                    'Showing last confirmed topology. Refresh before reviewing a change.',
                  )
                : coverage === 'unsupported'
                  ? t('webDashboard.orgChart.unsupported', 'Repository reporting is not available on this host.')
                  : coverage === 'denied'
                    ? t('webDashboard.orgChart.denied', 'You do not have access to repository reporting on this host.')
                    : t('webDashboard.orgChart.error', 'Could not load repository reporting.')}
          </span>
          {coverage === 'unsupported' ? null : (
            <Button
              className={target}
              size="sm"
              loading={busy}
              disabled={busy}
              onClick={() => void refreshCoordination(id)}
            >
              {t('webDashboard.orgChart.retryHost', 'Retry host')}
            </Button>
          )}
        </div>
      ))}
      {missing ? (
        <p role="status" className="text-po-dim">
          {t('webDashboard.orgChart.sessionMissing', 'Session closed or is no longer visible.')}
        </p>
      ) : null}
      {graph.nodes.length === 0 ? (
        loading ? (
          <LoadingState label={t('webDashboard.orgChart.loading', 'Loading organization chart')} />
        ) : (
          <EmptyState
            title={t('webDashboard.orgChart.view.emptyTitle', 'No assistants to chart yet')}
            description={t(
              'webDashboard.orgChart.view.emptyDescription',
              'Coordinator assistants appear here once a workspace has one.',
            )}
          />
        )
      ) : onSetUp && !tree ? (
        // A host that cannot be read says so above. Only a live one can be said to have no positions.
        notices.length > 0 ? null : (
          <EmptyState
            title={t('webDashboard.orgChart.reporting.emptyTitle', 'No positions yet')}
            description={t(
              'webDashboard.orgChart.reporting.emptyDescription',
              'Ask Po to create positions and choose who reports to whom. They will appear here.',
            )}
            action={{ label: t('webDashboard.orgChart.reporting.setUp', 'Set up with Po'), onAction: onSetUp }}
          />
        )
      ) : (
        <OrgChartWorkbench
          canvas={
            tree ? (
              <ReportingLines
                tree={tree}
                imageFor={imageFor}
                sessionIds={sessionIds}
                {...(selection === undefined ? {} : { selection })}
                onSelect={(next) => select(next)}
                dimmed={hosts.some(({ coverage }) => coverage === 'stale' || coverage === 'offline')}
              />
            ) : (
              <OrgChartCanvas
                graph={graph}
                height={336}
                imageFor={imageFor}
                sessionIds={sessionIds}
                {...(selection === undefined ? {} : { selection })}
                onSelect={(next) => select(next)}
                dimmed={hosts.some(({ coverage }) => coverage === 'stale' || coverage === 'offline')}
                {...(centerOn === undefined ? {} : { centerOn })}
              />
            )
          }
          inspector={inspector}
          {...(model === undefined ? {} : { inspectorTitle: model.subject.name })}
          onCloseInspector={() => select(null)}
        />
      )}
      {reviewGroup && search.review ? (
        <CoordinationReviewDialog
          key={reviewGroup.id + ':' + search.review}
          host={reviewGroup}
          workspace={search.review}
          review={reviewGroup.review}
          label={reviewGroup.workspaces.find(({ id }) => id === search.review)?.name}
          busy={hosts.find(({ id }) => id === reviewGroup.id)?.busy}
          writable={reviewGroup.coverage === 'live' && reviewGroup.id !== PO_CLOUD_HOST_ID}
        />
      ) : null}
    </div>
  );
}

export function OrgChartView({
  hosts: inventory,
  hostId,
  sessionIds,
  search,
  onSearchChange,
  openActionTarget,
  onSetUp,
}: OrgChartViewProps) {
  const t = useT();
  const scope = hostId ?? defaultHostId() ?? LOCAL_CHART_HOST;
  const hosts = useCoordinationHosts(inventory, scope);
  if (search.host !== undefined && search.host !== scope)
    return <EmptyState title={t('webDashboard.orgChart.hostUnavailable', 'Selected host is unavailable')} />;
  const scoped = { ...search, host: scope };
  const list = search.view === 'list' ? projectOrgChart(hosts, scoped).hosts[0] : undefined;
  return (
    <section aria-label={t('webDashboard.orgChart.title', 'Organization chart')} className="grid min-w-0 gap-2">
      {list ? (
        <>
          <Button variant="ghost" className={target} onClick={() => onSearchChange({ ...scoped, view: 'canvas' })}>
            {t('webDashboard.orgChart.view.canvas', 'Canvas')}
          </Button>
          <Inventory host={list} search={scoped} busy={hosts[0]?.busy} onSearchChange={onSearchChange} />
        </>
      ) : (
        <CanvasMode
          openActionTarget={openActionTarget}
          key={scope}
          hosts={hosts}
          scope={scope}
          search={scoped}
          sessionIds={sessionIds}
          onSearchChange={onSearchChange}
          {...(onSetUp === undefined ? {} : { onSetUp })}
        />
      )}
    </section>
  );
}
