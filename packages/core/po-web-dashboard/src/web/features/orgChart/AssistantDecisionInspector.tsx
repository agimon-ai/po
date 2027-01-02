import { useT } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  Badge,
  Button,
  CloseIcon,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { ProgressDetail } from './AssistantProgressView';

/** A related assistant shown as a chip; clicking it pivots the canvas and the inspector to that seat. */
export interface InspectorPeer {
  id: string;
  name: string;
  coordinator?: boolean;
  image?: string;
}

export interface AssistantDecisionInspectorProps {
  openActionTarget?: import('@agimon-ai/po-core/web').WebPluginSlotProps['openActionTarget'];
  subject: {
    progress?: import('@agimon-ai/po-core/apiContracts').AssistantProgress | undefined;
    result?: import('../../lib/orgChartGraph').OrgPositionResult | undefined;
    kind: 'home' | 'coordinator' | 'member';
    name: string;
    hostName: string;
    image?: string;
    workspaceName?: string;
    /** Its org chart position, shown in place of the generic role. */
    position?: string;
    state: 'live' | 'dormant' | 'unassigned';
  };
  related: { reportsTo?: InspectorPeer; coordinates: InspectorPeer[]; workspaceAssistants: InspectorPeer[] };
  /** A pending coordination review for this workspace, as its short title. */
  pendingReview?: string;
  boundary: {
    text?: string;
    author?: 'owner' | 'member';
    /** Editable only for a live coordinator seat with a save token. */
    editable: boolean;
    /** For a member assistant: the workspace whose boundary applies. */
    appliesFrom?: string;
  };
  delegation?: { nominee: string; notice?: string };
  /** A one-line wake summary such as "Every 1 hour · Profile". */
  wake?: string;
  /** Plain reason the controls are read-only (stale host, not the owner, Po Cloud). */
  readOnlyReason?: string;
  /** A 409 revision conflict from this host. */
  conflictHost?: string;
  /** After a clear: whether Undo can restore the previous boundary with a fresh token. */
  cleared?: { canUndo: boolean };
  /** Opens the clear confirmation on first render (story and deep-link use). */
  clearConfirmOpen?: boolean;
  saving?: boolean;
  onClose?: () => void;
  onSelectPeer?: (id: string) => void;
  onOpenSession?: () => void;
  onOpenWorkspace?: () => void;
  onWake?: () => void;
  onOpenReview?: () => void;
  onJumpToCoordinator?: () => void;
  onSave?: (text: string) => void;
  onClear?: () => void;
  onUndo?: () => void;
  onRefresh?: () => void;
  /** Whether the boundary draft differs from the saved text, so the caller can guard a selection switch. */
  onDraftChange?: (dirty: boolean) => void;
}

const target = 'min-h-11 sm:min-h-8 motion-reduce:transition-none';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 border-t border-po-border-soft pt-3">
      <h3 className="text-sm font-semibold text-po-hi">{title}</h3>
      {children}
    </section>
  );
}

/**
 * The Decision Control Inspector for one selected seat: identity, quick actions, related assistants to pivot
 * to, a pending review, the decision boundary, delegation authority and wake cadence. Presentational: the
 * caller owns topology, saving and selection; only the draft text is local, so key it by the selected seat.
 */
export function AssistantDecisionInspector(props: AssistantDecisionInspectorProps) {
  const { subject, related, boundary } = props;
  const t = useT();
  const [draft, setDraft] = useState(boundary.text ?? '');
  const editable = boundary.editable && props.readOnlyReason === undefined && props.conflictHost === undefined;
  const role =
    subject.kind === 'home'
      ? t('webDashboard.orgChart.inspector.roleHome', 'Home coordinator')
      : subject.kind === 'coordinator'
        ? t('webDashboard.orgChart.inspector.roleCoordinator', 'Coordinator assistant')
        : t('webDashboard.orgChart.inspector.roleMember', 'Assistant');
  const peerChip = (peer: InspectorPeer) => (
    <Button
      key={peer.id}
      size="sm"
      className={`${target} max-w-full rounded-full`}
      onClick={() => props.onSelectPeer?.(peer.id)}
    >
      <AgentAvatar name={peer.name} {...(peer.image ? { image: peer.image } : {})} size="sm" />
      <span className="truncate">{peer.name}</span>
    </Button>
  );
  const peers: [string, InspectorPeer[]][] = [
    [t('webDashboard.orgChart.inspector.reportsTo', 'Reports to'), related.reportsTo ? [related.reportsTo] : []],
    [
      subject.position === undefined
        ? t('webDashboard.orgChart.inspector.coordinates', 'Coordinates')
        : t('webDashboard.orgChart.inspector.directReports', 'Direct reports'),
      related.coordinates,
    ],
    [t('webDashboard.orgChart.inspector.workspaceAssistants', 'Workspace assistants'), related.workspaceAssistants],
  ];

  return (
    <div className="grid min-w-0 content-start gap-3 p-4 text-po-text">
      <header className="flex min-w-0 items-start gap-3">
        {subject.state === 'unassigned' ? null : (
          <AgentAvatar
            name={subject.name}
            {...(subject.image ? { image: subject.image } : {})}
            size="xl"
            dormant={subject.state === 'dormant'}
          />
        )}
        <div className="grid min-w-0 flex-1 gap-1">
          <h2 className="truncate text-lg font-semibold text-po-hi">{subject.name}</h2>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="green" size="xs">
              {subject.position ?? role}
            </Badge>
            {subject.state === 'unassigned' ? null : (
              <Badge tone={subject.state === 'live' ? 'cyan' : 'yellow'} size="xs">
                {subject.state === 'live'
                  ? t('webDashboard.orgChart.inspector.live', 'Live')
                  : t('webDashboard.orgChart.inspector.dormant', 'Dormant')}
              </Badge>
            )}
          </div>
          <p className="truncate text-sm text-po-dim">
            {subject.workspaceName ? subject.hostName + ' · ' + subject.workspaceName : subject.hostName}
          </p>
        </div>
        {props.onClose ? (
          <Button
            variant="ghost"
            size="icon-md"
            className="min-h-11 min-w-11 shrink-0 sm:min-h-8 sm:min-w-8"
            aria-label={t('webDashboard.orgChart.inspector.close', 'Close inspector')}
            onClick={props.onClose}
          >
            <CloseIcon className="size-4" />
          </Button>
        ) : null}
      </header>
      {subject.progress ? (
        <ProgressDetail progress={subject.progress} result={subject.result} open={props.openActionTarget} />
      ) : null}

      <div className="flex flex-wrap gap-2">
        {props.onOpenSession ? (
          <Button size="sm" variant="primary" className={target} onClick={props.onOpenSession}>
            {t('webDashboard.orgChart.inspector.openSession', 'Open assistant session')}
          </Button>
        ) : null}
        {props.onOpenWorkspace ? (
          <Button size="sm" className={target} onClick={props.onOpenWorkspace}>
            {t('webDashboard.orgChart.inspector.openWorkspace', 'Open workspace')}
          </Button>
        ) : null}
        {props.onWake && subject.state === 'dormant' && props.readOnlyReason === undefined ? (
          <Button size="sm" className={target} onClick={props.onWake}>
            {t('webDashboard.orgChart.inspector.wake', 'Wake {name}', { name: subject.name })}
          </Button>
        ) : null}
      </div>

      {props.conflictHost ? (
        <div role="alert" className="grid gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm">
          <p className="text-po-hi">
            {t(
              'webDashboard.orgChart.inspector.conflict',
              'This changed on {host}. Refresh to review the latest before saving.',
              { host: props.conflictHost },
            )}
          </p>
          <Button size="sm" className={`${target} justify-self-start`} onClick={props.onRefresh}>
            {t('webDashboard.orgChart.inspector.refresh', 'Refresh topology')}
          </Button>
        </div>
      ) : null}
      {props.readOnlyReason ? (
        <p role="status" className="rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm text-po-hi">
          {props.readOnlyReason}
        </p>
      ) : null}

      {peers.some(([, list]) => list.length > 0) ? (
        <Section title={t('webDashboard.orgChart.inspector.related', 'Related assistants')}>
          {peers.map(([label, list]) =>
            list.length === 0 ? null : (
              <div key={label} className="grid gap-1">
                <span className="text-sm text-po-dim">{label}</span>
                <div className="flex min-w-0 flex-wrap gap-1.5">{list.map(peerChip)}</div>
              </div>
            ),
          )}
        </Section>
      ) : null}

      {props.pendingReview ? (
        <div className="grid gap-2 rounded-md border border-po-edge-magenta bg-po-tint-magenta p-3 text-sm">
          <p className="font-semibold text-po-hi">
            {t('webDashboard.orgChart.inspector.reviewTitle', 'Coordination review waiting')}
          </p>
          <p className="text-po-text">{props.pendingReview}</p>
          <Button size="sm" variant="secondary" className={`${target} justify-self-start`} onClick={props.onOpenReview}>
            {t('webDashboard.orgChart.inspector.openReview', 'Review change')}
          </Button>
        </div>
      ) : null}

      <Section title={t('webDashboard.orgChart.inspector.boundary', 'Decision boundary')}>
        {boundary.appliesFrom ? (
          <>
            <p className="text-sm text-po-dim">
              {t('webDashboard.orgChart.inspector.appliesFrom', 'Applies from {workspace}', {
                workspace: boundary.appliesFrom,
              })}
            </p>
            <p className="whitespace-pre-wrap break-words text-sm text-po-text">
              {boundary.text ?? t('webDashboard.orgChart.inspector.noBoundary', 'No decision boundary set.')}
            </p>
            {props.onJumpToCoordinator ? (
              <Button size="sm" className={`${target} justify-self-start`} onClick={props.onJumpToCoordinator}>
                {t('webDashboard.orgChart.inspector.jump', 'Jump to {workspace} coordinator', {
                  workspace: boundary.appliesFrom,
                })}
              </Button>
            ) : null}
          </>
        ) : props.cleared ? (
          <div role="status" className="grid gap-2 rounded-md border border-po-border p-3 text-sm">
            <p className="text-po-hi">{t('webDashboard.orgChart.inspector.cleared', 'Decision boundary cleared.')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" className={target} disabled={!props.cleared.canUndo} onClick={props.onUndo}>
                {t('webDashboard.orgChart.inspector.undo', 'Undo')}
              </Button>
              {props.cleared.canUndo ? null : (
                <>
                  <span className="text-po-dim">
                    {t('webDashboard.orgChart.inspector.undoStale', 'Refresh to restore the previous boundary')}
                  </span>
                  <Button size="sm" className={target} onClick={props.onRefresh}>
                    {t('webDashboard.orgChart.inspector.refresh', 'Refresh topology')}
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : editable ? (
          <>
            {boundary.author ? (
              <p className="text-sm text-po-dim">
                {boundary.author === 'owner'
                  ? t('webDashboard.orgChart.boundaryAuthorOwner', 'Set by owner')
                  : t('webDashboard.orgChart.boundaryAuthorMember', 'Set by member coordinator')}
              </p>
            ) : null}
            <Textarea
              aria-label={t('webDashboard.orgChart.inspector.boundary', 'Decision boundary')}
              rows={4}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                props.onDraftChange?.(event.target.value !== (boundary.text ?? ''));
              }}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="primary"
                className={target}
                disabled={props.saving === true || draft === (boundary.text ?? '')}
                onClick={() => props.onSave?.(draft)}
              >
                {t('webDashboard.orgChart.saveBoundary', 'Save boundary')}
              </Button>
              {boundary.text ? (
                <ClearBoundary text={boundary.text} open={props.clearConfirmOpen === true} onClear={props.onClear} />
              ) : null}
            </div>
          </>
        ) : (
          <p className="whitespace-pre-wrap break-words text-sm text-po-text">
            {boundary.text ?? t('webDashboard.orgChart.inspector.noBoundary', 'No decision boundary set.')}
          </p>
        )}
      </Section>

      {props.delegation ? (
        <Section title={t('webDashboard.orgChart.inspector.delegation', 'Delegation authority')}>
          <p className="text-sm text-po-text">{props.delegation.nominee}</p>
          {props.delegation.notice ? <p className="text-sm text-po-yellow">{props.delegation.notice}</p> : null}
        </Section>
      ) : null}

      {props.wake ? (
        <Section title={t('webDashboard.orgChart.inspector.wakeCadence', 'Wake cadence')}>
          <p className="text-sm text-po-text">{props.wake}</p>
        </Section>
      ) : null}
    </div>
  );
}

function ClearBoundary({ text, open, onClear }: { text: string; open: boolean; onClear?: () => void }) {
  const t = useT();
  return (
    <Dialog defaultOpen={open}>
      <DialogTrigger asChild>
        <Button size="sm" variant="danger-outline" className={target}>
          {t('webDashboard.orgChart.inspector.clear', 'Clear')}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('webDashboard.orgChart.inspector.clearTitle', 'Clear decision boundary?')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {t(
              'webDashboard.orgChart.inspector.clearDescription',
              'The coordinator will act without this boundary until a new one is saved. You can undo right after.',
            )}
          </DialogDescription>
          <blockquote className="whitespace-pre-wrap break-words rounded-md border border-po-border p-3 text-sm text-po-text">
            {text}
          </blockquote>
          <DialogFooter className="flex-wrap">
            <DialogClose asChild>
              <Button className={target}>{t('webDashboard.orgChart.inspector.cancel', 'Cancel')}</Button>
            </DialogClose>
            <DialogClose asChild>
              <Button className={target} variant="danger" onClick={onClear}>
                {t('webDashboard.orgChart.inspector.confirmClear', 'Clear boundary')}
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
