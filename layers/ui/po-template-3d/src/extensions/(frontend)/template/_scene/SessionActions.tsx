import type { WebTemplateRail, WebTemplateRailSession } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
} from '@agimon-ai/po-web-components';
import { defaultHostId, splitHostId } from '@agimon-ai/po-web-dashboard';
import { useState } from 'react';

export function SessionActions({
  rail,
  session,
  workspace,
  dismiss,
}: {
  rail: WebTemplateRail;
  session: WebTemplateRailSession;
  workspace: string;
  dismiss: () => void;
}) {
  const { actions } = rail;
  const { id, name } = session;
  const hostId = splitHostId(id)?.hostId ?? defaultHostId();
  const host = rail.coordinatorHosts?.find((item) => item.hostId === hostId)?.label ?? hostId;
  const [mode, setMode] = useState<'Rename' | 'Remove' | 'Restart'>();
  const [draft, setDraft] = useState(name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const restartBlocked = session.restarting || session.restartBlocked;
  async function submit() {
    if (pending || session.canInteract === false) return;
    if (mode === 'Rename' && draft.trim()) actions.renameSession(id, draft.trim());
    if (mode === 'Restart' && !restartBlocked) actions.restartSession(id);
    if (mode === 'Remove') {
      setPending(true);
      try {
        const result = await actions.removeSession(id);
        if (result) {
          setError(result.error);
          return;
        }
      } catch {
        setError('Removal could not be confirmed. Check Crew before trying again.');
        return;
      } finally {
        setPending(false);
      }
    }
    setMode(undefined);
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="min-h-11 min-w-11" aria-label={'Actions for ' + name}>
            ⋯
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="max-h-[80dvh] overflow-auto [&_[role=menuitem]]:min-h-11">
          {actions.renderSessionMenuItems(id)}
          {session.canInteract !== false && (
            <>
              <DropdownMenuItem
                onSelect={() => {
                  setDraft(name);
                  setMode('Rename');
                }}
              >
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  dismiss();
                  actions.resumeSession(id);
                }}
              >
                Resume
              </DropdownMenuItem>
              {actions.openMoveSession && session.move && (
                <DropdownMenuItem
                  disabled={session.restarting || session.move.blocked}
                  onSelect={() => {
                    dismiss();
                    actions.openMoveSession?.(id);
                  }}
                >
                  Move to workspace
                </DropdownMenuItem>
              )}
              <DropdownMenuItem disabled={restartBlocked} onSelect={() => setMode('Restart')}>
                Restart
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  setError('');
                  setMode('Remove');
                }}
              >
                Remove
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={!!mode && session.canInteract !== false}
        onOpenChange={(open) => {
          if (!open && !pending) setMode(undefined);
        }}
      >
        <DialogContent className="gap-4 overflow-y-auto rounded-2xl p-5 sm:p-6">
          <div className="space-y-1 [overflow-wrap:anywhere]">
            <DialogTitle>
              {mode} {name}?
            </DialogTitle>
            <p className="break-words text-sm text-po-dim">
              {host && host + ' · '}
              {workspace}
            </p>
          </div>
          <DialogDescription>
            {mode === 'Remove'
              ? 'This stops the session and removes it from the list.'
              : mode === 'Restart'
                ? 'Restart the session and reload its extensions.'
                : 'Choose a session name.'}
          </DialogDescription>
          {mode === 'Rename' && (
            <Input aria-label="Session name" value={draft} onChange={(event) => setDraft(event.currentTarget.value)} />
          )}
          {error && <output className="text-sm text-po-red [overflow-wrap:anywhere]">{error}</output>}
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button className="min-h-11" disabled={pending} onClick={() => setMode(undefined)}>
              Cancel
            </Button>
            <Button
              className="min-h-11"
              variant={mode === 'Remove' ? 'danger' : 'primary'}
              disabled={pending || (mode === 'Restart' && restartBlocked) || (mode === 'Rename' && !draft.trim())}
              onClick={() => void submit()}
            >
              {mode}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
