import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Dialog, Button, CodeBlock, Input, Spinner, DialogContent, DialogTitle } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useId, useRef, useState } from 'react';

import { RIFT_INSTALL_COMMAND } from '../../../../../../constants/git';
import {
  requestWorktreeCreate,
  worktreeActivity,
  worktreeCreateDialog,
  worktreesChannel,
} from '../../_lib/worktreesActivityStore';

export function WorktreeCreateOverlay(props: WebPluginSlotProps) {
  const t = useT();
  const target = useStore(worktreeCreateDialog.store);
  const { holdSessionChannels } = props;
  useEffect(() => {
    if (target === null) return;
    return holdSessionChannels?.(target.sessionId, (frame) => {
      if (frame.type !== worktreesChannel.channel) return;
      const payload = worktreesChannel.parse(frame.payload);
      if (payload !== null) worktreesChannel.apply(target.sessionId, payload);
    });
  }, [target, holdSessionChannels]);
  if (target === null) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) worktreeCreateDialog.update(() => null);
      }}
    >
      <DialogContent
        width="md"
        className="w-96 overflow-y-auto border-0"
        data-testid="session-worktree-dialog"
        aria-describedby={undefined}
      >
        <DialogTitle className="sr-only">{t('git.ui.createAWorktreeSession', 'Create a worktree session')}</DialogTitle>
        <WorktreeCreateForm
          {...props}
          key={`${target.sessionId}:${target.reservationId ?? ''}`}
          sessionId={target.sessionId}
          sessionReservationId={target.reservationId}
          onCancel={() => worktreeCreateDialog.update(() => null)}
          onCreated={() => worktreeCreateDialog.update(() => null)}
        />
      </DialogContent>
    </Dialog>
  );
}

export function WorktreeCreateForm({
  sessionId,
  sessionReservationId,
  onCancel,
  onRequested,
  onCreated,
}: WebPluginSlotProps & {
  onCancel: () => void;
  onRequested?: (branch: string) => void;
  /** Called once the hub finishes this form's request without a create error. */
  onCreated?: () => void;
}) {
  const session = useStore(worktreeActivity.store, (state) => worktreeActivity.select(state, sessionId));
  const [branch, setBranch] = useState('');
  const [baseRef, setBaseRef] = useState('');
  // The hub owns `pending`; a request is done once it was seen and cleared, or its record arrived.
  const sent = useRef<{ branch: string; sawPending: boolean } | undefined>(undefined);
  useEffect(() => {
    const request = sent.current;
    if (request === undefined) return;
    if (session.pending !== undefined) {
      request.sawPending = true;
      return;
    }
    const arrived = session.worktrees.some((worktree) => worktree.branch === request.branch);
    if (!arrived && !request.sawPending) return;
    sent.current = undefined;
    if (session.errorTarget?.action !== 'create') onCreated?.();
  }, [session.pending, session.worktrees, session.errorTarget, onCreated]);
  return (
    <WorktreeCreateView
      branch={branch}
      baseRef={baseRef}
      onBranchChange={setBranch}
      onBaseChange={setBaseRef}
      busy={session.pending !== undefined}
      error={session.errorTarget?.action === 'create' ? session.error : undefined}
      riftMissing={session.errorTarget?.action === 'create' && session.errorTarget.riftMissing === true}
      onCancel={onCancel}
      onCreate={() => {
        if (sessionId !== null) {
          sent.current = { branch: branch.trim(), sawPending: false };
          onRequested?.(branch.trim());
          requestWorktreeCreate(sessionId, branch, baseRef, sessionReservationId);
        }
      }}
      disabled={sessionId === null}
    />
  );
}
export function WorktreeCreateView({
  branch,
  baseRef,
  onBranchChange,
  onBaseChange,
  busy = false,
  error,
  riftMissing = false,
  onCancel,
  onCreate,
  disabled = false,
}: {
  branch: string;
  baseRef: string;
  onBranchChange?: (value: string) => void;
  onBaseChange?: (value: string) => void;
  busy?: boolean;
  error?: string;
  /** The create failed because the repository uses Rift and its CLI is missing. */
  riftMissing?: boolean;
  onCancel?: () => void;
  onCreate?: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  const id = useId();
  return (
    <div className="rounded-lg border border-po-border-soft bg-po-panel p-5 text-po-text shadow-sm">
      <h2 id={`${id}-title`} className="text-xl font-semibold text-po-hi">
        {t('git.ui.createAWorktreeSession', 'Create a worktree session')}
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-po-dim">
        {t(
          'git.ui.createASeparateCheckoutAndSessionWithoutMovingYourExistingSessions',
          'Create a separate checkout and session without moving your existing sessions.',
        )}
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !disabled && branch.trim()) onCreate?.();
        }}
      >
        <div className="mt-5 flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-branch`} className="text-base font-medium">
              {t('git.ui.branch', 'Branch')}
            </label>
            <Input
              id={`${id}-branch`}
              data-testid="git-worktree-branch"
              className="font-mono"
              placeholder="wt/fix-auth" // no-untranslated-jsx: ignore - sample branch name
              value={branch}
              onChange={(e) => onBranchChange?.(e.target.value)}
              disabled={busy}
              aria-invalid={!!error && !riftMissing}
              aria-describedby={error && !riftMissing ? `${id}-error` : undefined}
            />
            {riftMissing ? (
              <div
                data-testid="rift-install-notice"
                role="alert"
                className="flex flex-col gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-3 text-sm text-po-hi"
              >
                <p>
                  {t(
                    'git.ui.thisRepositoryUsesRiftAndItsCLIIsNotInstalledHereRunTheseInTheRepositoryRootThenTryAgain',
                    'This repository uses Rift, and its CLI is not installed here. Run these in the repository root, then try again.',
                  )}
                </p>
                <CodeBlock
                  text={`${RIFT_INSTALL_COMMAND}
rift init`}
                  className="language-bash"
                />
              </div>
            ) : (
              error && (
                <p id={`${id}-error`} role="alert" data-testid="git-worktree-error" className="text-sm text-po-red">
                  {error}
                </p>
              )
            )}
          </div>
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-base`} className="text-base font-medium">
              {t('git.ui.startFrom', 'Start from')}
            </label>
            <Input
              id={`${id}-base`}
              data-testid="git-worktree-base"
              className="font-mono"
              placeholder={t('git.ui.currentBranch', 'Current branch')}
              value={baseRef}
              onChange={(e) => onBaseChange?.(e.target.value)}
              disabled={busy}
            />
          </div>
        </div>
        <footer className="mt-5 flex items-center justify-end gap-2 border-t border-po-border-soft pt-4">
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            {t('git.ui.cancel', 'Cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            data-testid="git-worktree-create"
            disabled={busy || disabled || !branch.trim()}
          >
            {busy && <Spinner className="size-3" label={t('git.ui.creatingWorktree', 'Creating worktree')} />}
            {busy
              ? t('git.ui.creatingWorktreePending', 'Creating worktree...')
              : riftMissing
                ? t('git.ui.tryAgain', 'Try again')
                : t('git.ui.createWorktree', 'Create worktree')}
          </Button>
        </footer>
      </form>
    </div>
  );
}
