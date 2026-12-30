import {
  railWork,
  useT,
  type WebTemplateRailActions,
  type WebTemplateRailSession,
  type WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  LockIcon,
  UsersIcon,
  PlusIcon,
} from '@agimon-ai/po-web-components';
import { groupRailSessions, railSummaries, useDashboardState } from '@agimon-ai/po-web-dashboard';
import { chartAddress, OrganizationChartLink } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { Fragment } from 'react';

import { richText } from '../_lib/richText';
import { ElegantBranch, ElegantSessionCard } from './ElegantSessionCard';
import { ElegantSessionWork } from './ElegantSessionWork';

/** A workspace label over its sessions; its new-session and menu buttons always show. */
export function ElegantWorkspaceGroup({
  workspace,
  actions,
  showPersona = true,
}: {
  workspace: WebTemplateRailWorkspace;
  actions: WebTemplateRailActions;
  showPersona?: boolean;
}) {
  const t = useT();
  const address = chartAddress(workspace.id);
  const key = `rail/workspace/${address.host}/${workspace.id}`;
  const [removeOpen, setRemoveOpen] = useDashboardState(`${key}/open`, false);
  const [removeError, setRemoveError] = useDashboardState(`${key}/error`, '');
  const [removing, setRemoving, removingState] = useDashboardState(`${key}/removing`, false);
  const [coordinatorError, setCoordinatorError] = useDashboardState(`${key}/coordinator-error`, '');
  const { id, name, root, available, legacy } = workspace;
  const rows = railWork(workspace.sessions);
  const summaries = useStore(railSummaries, (state) => state);
  const { data, headings } = groupRailSessions(rows.sessions, summaries);
  const shared = workspace.git;
  const card = (session: WebTemplateRailSession) => (
    <ElegantSessionCard
      key={session.id}
      session={session}
      actions={actions}
      showPersona={showPersona}
      showBranch={shared === undefined || session.git?.branch !== shared.branch}
      // Home hides its backing workspace, so its coordinator is named after the Home entry instead.
      {...(session.coordinatorEligible === true
        ? { coordinates: workspace.kind === 'session' ? t('templateElegant.rail.home', 'Home') : name }
        : {})}
    />
  );
  const cards = data.map((session) => {
    const heading = headings.get(session.id);
    const Icon = heading === 'personal' ? LockIcon : UsersIcon;
    return (
      <Fragment key={session.id}>
        {heading ? (
          <h3 className="flex items-center gap-2 px-2.5 py-2 text-sm font-medium text-po-dim">
            <Icon aria-hidden className="size-4" />
            {heading === 'personal'
              ? t('webDashboard.rail.personalGroup', 'Personal')
              : t('webDashboard.rail.sharedGroup', 'Shared')}
            <span className="flex-1 border-t border-po-border" />
          </h3>
        ) : null}
        {card(session)}
        <ElegantSessionWork session={session} work={rows.work.get(session.id)} actions={actions} />
      </Fragment>
    );
  });
  const addCoordinator = async (): Promise<void> => {
    setCoordinatorError('');
    const result = await actions.addCoordinator?.(id);
    if (result !== undefined) setCoordinatorError(result.error);
  };
  if (workspace.kind === 'session')
    return workspace.sessions.length === 0 ? null : (
      <div data-testid={`session-group-${id}`} className="flex flex-col gap-0.5">
        {cards}
      </div>
    );
  const closeRemoval = () => {
    setRemoveOpen(false);
  };
  const canConfirm = !removing;
  const unregister = async (): Promise<void> => {
    if (!canConfirm || removingState.state || chartAddress(id).host !== address.host) return;
    setRemoving(true);
    setRemoveError('');
    const result = await actions.deleteWorkspace(id);
    setRemoving(false);
    if (result !== undefined) setRemoveError(result.error);
    else closeRemoval();
  };
  return (
    <section
      data-testid={`workspace-group-${id}`}
      data-available={available}
      className="group/ws flex flex-col gap-0.5"
    >
      <div className="flex h-8 min-w-0 items-center gap-1 pl-2.5" title={root}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {!legacy && actions.openWorkspace ? (
            <button
              type="button"
              data-testid={`workspace-open-${id}`}
              onClick={() => actions.openWorkspace?.(id)}
              className="-ml-1 truncate rounded-sm px-1 text-left text-sm font-medium text-po-text outline-none hover:bg-po-panel/50 hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green/70"
              title={t('templateElegant.workspace.open', 'Open {name} workspace', { name })}
            >
              {name}
            </button>
          ) : (
            <p className="truncate text-sm font-medium text-po-dim">{name}</p>
          )}
          {shared ? <ElegantBranch git={shared} className="opacity-80" /> : null}
        </div>
        {legacy ? null : (
          <span className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon"
              data-testid={`workspace-new-session-${id}`}
              title={t('templateElegant.rail.newSession', 'New session')}
              aria-label={t('templateElegant.workspace.newSessionIn', 'New session in {name}', { name })}
              disabled={!available}
              onClick={() => actions.createSession(id)}
              className="text-po-dim hover:text-po-hi"
            >
              <PlusIcon className="size-3.5" />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid={`workspace-menu-${id}`}
                  title={t('templateElegant.workspace.actions', 'Workspace actions')}
                  aria-label={t('templateElegant.workspace.actionsFor', '{name} actions', { name })}
                  className="text-po-dim hover:text-po-hi"
                >
                  <KebabIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem disabled={!available} onSelect={() => actions.resumeInWorkspace(id)}>
                  {t('templateElegant.workspace.resume', 'Resume session')}
                </DropdownMenuItem>
                {actions.addCoordinator ? (
                  <DropdownMenuItem
                    data-testid={`workspace-add-coordinator-${id}`}
                    disabled={!available}
                    onSelect={() => void addCoordinator()}
                  >
                    {t('templateElegant.workspace.addBot', 'Add assistant')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem disabled={!available} onSelect={() => actions.openWorkspaceSettings(id)}>
                  {t('templateElegant.workspace.settings', 'Workspace settings')}
                </DropdownMenuItem>
                <DropdownMenuItem asChild className="min-h-11">
                  <OrganizationChartLink search={address}>
                    {t('templateElegant.workspace.showInChart', 'Show in chart')}
                  </OrganizationChartLink>
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  data-testid={`workspace-delete-${id}`}
                  onSelect={() => {
                    setRemoveError('');
                    setRemoveOpen(true);
                  }}
                >
                  {t('templateElegant.workspace.remove', 'Remove workspace')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        )}
      </div>
      {!available ? (
        <p className="px-2.5 text-sm text-po-red">
          {t('templateElegant.workspace.unavailable', 'Workspace unavailable')}
        </p>
      ) : null}
      {coordinatorError ? (
        <p data-testid={`workspace-coordinator-error-${id}`} className="px-2.5 text-sm text-po-red">
          {coordinatorError}
        </p>
      ) : null}
      {workspace.sessions.length > 0 ? <div className="flex flex-col gap-0.5">{cards}</div> : null}
      <Dialog open={removeOpen} onOpenChange={(next) => !next && !removing && closeRemoval()}>
        <DialogContent width="sm" data-testid={`workspace-delete-dialog-${id}`} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('templateElegant.workspace.removeTitle', 'Remove workspace')}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {richText(
                t(
                  'templateElegant.workspace.removeDescription',
                  'This removes {name} and all its sessions from Po. Running work will stop. Files at {root} stay on disk.',
                ),
                { name: <span className="font-semibold text-po-hi">{name}</span>, root: <code>{root}</code> },
              )}
            </DialogDescription>
            {removeError ? (
              <p data-testid={`workspace-delete-error-${id}`} className="text-sm text-po-red">
                {removeError}
              </p>
            ) : null}
            <DialogFooter>
              <Button
                variant="outline"
                size="md"
                data-testid={`workspace-delete-cancel-${id}`}
                disabled={removing}
                autoFocus
                onClick={closeRemoval}
              >
                {t('templateElegant.workspace.cancel', 'Cancel')}
              </Button>
              <Button
                variant="danger"
                size="md"
                data-testid={`workspace-delete-confirm-${id}`}
                disabled={!canConfirm}
                onClick={() => void unregister()}
              >
                {removing
                  ? t('templateElegant.workspace.removing', 'Removing…')
                  : t('templateElegant.workspace.removeConfirm', 'Remove')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </section>
  );
}
