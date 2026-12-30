import { railWork, useT, type WebTemplateRailActions, type WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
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
  FolderIcon,
  KebabIcon,
  LockIcon,
  PlusIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { groupRailSessions, railSummaries, useDashboardState } from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { Fragment } from 'react';

import { richText } from '../_lib/richText';
import { AdvancedSessionCard } from './AdvancedSessionCard';
import { AdvancedSessionWork } from './AdvancedSessionWork';

/** A folder heading over its sessions; only a hover tint marks the row. */
export function AdvancedWorkspaceGroup({
  workspace,
  actions,
  quiet = false,
  readOnly = false,
  coordinator,
  homeCoordinators,
}: {
  workspace: WebTemplateRailWorkspace;
  actions: WebTemplateRailActions;
  /** A compact row for a workspace without sessions; the path moves to the name's tooltip. */
  quiet?: boolean;
  /** No create, workspace or session menus: the host cannot change its workspaces or sessions here. */
  readOnly?: boolean;
  /** Incumbent coordinator from the unfiltered workspace, so pinning it does not hide replacement confirmation. */
  coordinator?: Pick<WebTemplateRailWorkspace['sessions'][number], 'id' | 'name'>;
  homeCoordinators?: ReadonlyMap<string, string | undefined>;
}) {
  const t = useT();
  const key = `rail/workspace/${workspace.id}`;
  const [removeOpen, setRemoveOpen] = useDashboardState(`${key}/open`, false);
  const [removeError, setRemoveError] = useDashboardState(`${key}/error`, '');
  const [removing, setRemoving, removingState] = useDashboardState(`${key}/removing`, false);
  const [coordinatorError, setCoordinatorError] = useDashboardState(`${key}/coordinator-error`, '');
  const { id, name, root, available, legacy } = workspace;
  const current = coordinator ?? workspace.sessions.find((session) => session.coordinator);
  const rows = railWork(workspace.sessions);
  const addCoordinator = async (): Promise<void> => {
    setCoordinatorError('');
    const result = await actions.addCoordinator?.(id);
    if (result !== undefined) setCoordinatorError(result.error);
  };
  const summaries = useStore(railSummaries, (state) => state);
  const { data, headings } = groupRailSessions(rows.sessions, summaries);
  const cards = data.map((session) => {
    const heading = headings.get(session.id);
    const Icon = heading === 'personal' ? LockIcon : UsersIcon;
    return (
      <Fragment key={session.id}>
        {heading ? (
          <h3 className="flex items-center gap-2 px-3 py-2 text-sm font-medium text-po-dim">
            <Icon aria-hidden className="size-4" />
            {heading === 'personal'
              ? t('webDashboard.rail.personalGroup', 'Personal')
              : t('webDashboard.rail.sharedGroup', 'Shared')}
            <span className="flex-1 border-t border-po-border" />
          </h3>
        ) : null}
        <AdvancedSessionCard
          session={session}
          actions={actions}
          readOnly={readOnly}
          coordinates={workspace.kind === 'session' ? t('templateAdvanced.rail.home', 'Home') : name}
          coordinatorEligible={session.coordinatorEligible === true}
          coordinator={
            homeCoordinators ? homeCoordinators.get(session.id) : current?.id === session.id ? undefined : current?.name
          }
        />
        <AdvancedSessionWork session={session} work={rows.work.get(session.id)} actions={actions} readOnly={readOnly} />
      </Fragment>
    );
  });
  if (workspace.kind === 'session')
    return workspace.sessions.length === 0 ? null : (
      <div data-testid={`session-group-${id}`} className="flex flex-col gap-1">
        {cards}
      </div>
    );
  const unregister = async (): Promise<void> => {
    if (removingState.state) return;
    setRemoving(true);
    setRemoveError('');
    const result = await actions.deleteWorkspace(id);
    setRemoving(false);
    if (result !== undefined) setRemoveError(result.error);
    else setRemoveOpen(false);
  };
  return (
    <section data-testid={`workspace-group-${id}`} data-available={available} className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-start gap-2.5 rounded-md px-2 py-1 transition-colors hover:bg-po-panel/60">
        {quiet ? null : <FolderIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-dim" />}
        <div className="flex min-w-0 flex-1 flex-col">
          {!legacy && actions.openWorkspace ? (
            <button
              type="button"
              data-testid={`workspace-open-${id}`}
              onClick={() => actions.openWorkspace?.(id)}
              className={`truncate rounded-sm text-left text-base text-po-hi outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 ${
                quiet ? 'font-medium' : 'font-semibold'
              }`}
              title={quiet ? root : t('templateAdvanced.workspace.open', 'Open {name} workspace', { name })}
            >
              {name}
            </button>
          ) : (
            <p
              className={`truncate text-base text-po-hi ${quiet ? 'font-medium' : 'font-semibold'}`}
              title={quiet ? root : undefined}
            >
              {name}
            </p>
          )}
          {quiet ? null : (
            <p className="truncate font-mono text-sm text-po-dim" title={root}>
              {root}
            </p>
          )}
        </div>
        {legacy || readOnly ? null : (
          <>
            <Button
              variant="ghost"
              size="icon"
              data-testid={`workspace-new-session-${id}`}
              title={t('templateAdvanced.rail.newSession', 'New session')}
              aria-label={t('templateAdvanced.workspace.newSessionIn', 'New session in {name}', { name })}
              disabled={!available}
              onClick={() => actions.createSession(id)}
              className="text-po-faint hover:text-po-hi"
            >
              <PlusIcon className="size-3.5" />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid={`workspace-menu-${id}`}
                  title={t('templateAdvanced.workspace.actions', 'Workspace actions')}
                  aria-label={t('templateAdvanced.workspace.actionsFor', '{name} actions', { name })}
                  className="text-po-faint hover:text-po-hi"
                >
                  <KebabIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem disabled={!available} onSelect={() => actions.resumeInWorkspace(id)}>
                  {t('templateAdvanced.workspace.resume', 'Resume Session')}
                </DropdownMenuItem>
                {actions.addCoordinator ? (
                  <DropdownMenuItem
                    data-testid={`workspace-add-coordinator-${id}`}
                    disabled={!available}
                    onSelect={() => void addCoordinator()}
                  >
                    {t('templateAdvanced.workspace.addBot', 'Add assistant')}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem disabled={!available} onSelect={() => actions.openWorkspaceSettings(id)}>
                  {t('templateAdvanced.workspace.settings', 'Workspace Settings')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  data-testid={`workspace-delete-${id}`}
                  onSelect={() => {
                    setRemoveError('');
                    setRemoveOpen(true);
                  }}
                >
                  {t('templateAdvanced.workspace.delete', 'Delete Workspace')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
      {!available ? (
        <p className="px-9 text-sm text-po-red">
          {t('templateAdvanced.workspace.unavailable', 'Workspace unavailable')}
        </p>
      ) : null}
      {coordinatorError ? (
        <p data-testid={`workspace-coordinator-error-${id}`} className="px-9 text-sm text-po-red">
          {coordinatorError}
        </p>
      ) : null}
      {workspace.sessions.length > 0 ? <div className="flex flex-col gap-1">{cards}</div> : null}
      <Dialog open={removeOpen} onOpenChange={(next) => !next && !removing && setRemoveOpen(false)}>
        <DialogContent width="sm" data-testid={`workspace-delete-dialog-${id}`} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('templateAdvanced.workspace.deleteTitle', 'delete workspace')}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {richText(
                t(
                  'templateAdvanced.workspace.deleteDescription',
                  'this removes {name} and all its sessions from Po. running work will stop. files at {root} stay on disk.',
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
                onClick={() => setRemoveOpen(false)}
              >
                {t('templateAdvanced.workspace.cancel', 'cancel')}
              </Button>
              <Button
                variant="danger"
                size="md"
                data-testid={`workspace-delete-confirm-${id}`}
                disabled={removing}
                onClick={() => void unregister()}
              >
                {removing
                  ? t('templateAdvanced.workspace.deleting', 'deleting…')
                  : t('templateAdvanced.workspace.deleteConfirm', 'delete')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </section>
  );
}
