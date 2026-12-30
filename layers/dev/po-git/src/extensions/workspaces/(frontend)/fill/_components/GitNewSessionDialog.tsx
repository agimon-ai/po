import { t } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  CheckIcon,
  CodeBlock,
  Dialog,
  DialogContent,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  FolderIcon,
  Input,
  KebabIcon,
  launchProfileChoice,
  ProfilePicker,
  type ProfilePickerProfile,
  type ProfilePickerStatus,
  TrashIcon,
  useProfileCatalog,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';
import { useEffect, useEffectEvent, useState } from 'react';

import { api } from '../../../../../../generated/client';
import { RIFT_INSTALL_COMMAND } from '../../../../../constants/git';
import type { GitBranchesResponse, GitSessionCreated } from '../../../../../types/gitSessions';
import {
  sparseOptions,
  baseOptions,
  branchOptions,
  type BranchOption,
  busyNote,
  defaultSessionMode,
  createRequest,
  folderName,
  formProblem,
  launchSelection,
  MAX_LISTED,
  type NewSessionFormState,
  type NewSessionMode,
} from '../../_lib/newSessionForm';

function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-2 text-base text-po-text">
      <span>{label}</span>
      {children}
    </label>
  );
}

export interface GitNewSessionDialogViewProps {
  workspaceRoot: string;
  branches: GitBranchesResponse | null;
  loadError?: string;
  initialForm?: Partial<NewSessionFormState>;
  busy?: boolean;
  error?: string;
  /** The create failed because the repository uses Rift and its CLI is missing. */
  riftMissing?: boolean;
  /** Absent when the host offers no profile list, which then shows no picker. */
  profileCatalog?: { profiles: readonly ProfilePickerProfile[]; status: ProfilePickerStatus; defaultProfile?: string };
  /** Target composition only until rendered approval; production does not supply this yet. */
  sparseCheckout?: Pick<GitBranchesResponse, 'sparseProfiles' | 'defaultSparseProfile'>;
  onClose: () => void;
  onCreate: (form: NewSessionFormState) => void;
  onDeleteBranch?: (branch: string) => Promise<boolean>;
  onOpenBranchFolder?: (branch: string) => void;
}

/** Inline presentation also lets story capture inspect content, rather than a portal-only root. */
export function GitNewSessionDialogView({
  workspaceRoot,
  branches,
  loadError = '',
  initialForm,
  busy = false,
  error = '',
  riftMissing = false,
  profileCatalog,
  sparseCheckout,
  onClose,
  onCreate,
  onDeleteBranch,
  onOpenBranchFolder,
}: GitNewSessionDialogViewProps) {
  const t = useT();
  const [form, setForm] = useState<NewSessionFormState>({
    mode: 'existing',
    newBranch: '',
    baseRef: branches?.defaultBase ?? '',
    name: '',
    ...initialForm,
  });
  const [query, setQuery] = useState('');
  // Until the person picks a tab, the default follows the loaded branches: `new` when none can be checked out.
  const [modeChosen, setModeChosen] = useState(initialForm?.mode !== undefined);
  const [deleting, setDeleting] = useState<BranchOption>();
  const ready = branches?.repository === true && loadError === '';
  const loading = branches === null && loadError === '';
  const mode = ready || loading ? (modeChosen ? form.mode : defaultSessionMode(branches)) : 'plain';
  const state = { ...form, mode, baseRef: form.baseRef || branches?.defaultBase || '' };
  const problem = formProblem(t, state);
  const update = (patch: Partial<NewSessionFormState>): void => setForm((current) => ({ ...current, ...patch }));
  const options = branches === null ? [] : branchOptions(branches, query);
  const bases = branches === null ? [] : baseOptions(branches);
  const submit = (): void => {
    if (!busy && !loading && deleting === undefined && problem === undefined) onCreate(state);
  };
  return (
    <section
      data-testid="new-session-dialog"
      aria-label={t('git.ui.newSession', 'New session')}
      className="shrink-0 overflow-hidden rounded-lg border border-po-border bg-po-panel shadow-sm"
    >
      <header className="border-b border-po-border-soft px-6 py-4">
        <h3 className="text-xl font-semibold text-po-hi">{t('git.ui.newSession', 'New session')}</h3>
        <p className="mt-1 font-mono text-sm text-po-dim" title={workspaceRoot}>
          {folderName(workspaceRoot)}
        </p>
      </header>
      <div className="flex flex-col gap-5 p-6">
        {!ready ? (
          <p data-testid="git-new-session-plain-note" className="flex items-center gap-2 text-base text-po-dim">
            {loading ? <Spinner className="size-4" /> : null}
            {loading
              ? t('git.ui.readingBranchesPending', 'Reading branches...')
              : loadError ||
                t(
                  'git.ui.thisWorkspaceIsNotAGitCheckoutStartAPlainSessionInThisFolder',
                  'This workspace is not a git checkout. Start a plain session in this folder.',
                )}
          </p>
        ) : (
          <Tabs
            value={mode}
            onValueChange={(value) => {
              setModeChosen(true);
              update({ mode: value as NewSessionMode });
            }}
            className="flex flex-col gap-5"
          >
            <TabsList
              aria-label={t('git.ui.sessionKind', 'Session kind')}
              className="rounded-md border border-po-border-soft bg-po-bg p-1"
            >
              <TabsTrigger
                data-testid="git-new-session-mode-existing"
                value="existing"
                disabled={busy}
                className="flex-1 justify-center"
              >
                {t('git.ui.existingBranch', 'Existing branch')}
              </TabsTrigger>
              <TabsTrigger
                data-testid="git-new-session-mode-new"
                value="new"
                disabled={busy}
                className="flex-1 justify-center"
              >
                {t('git.ui.newBranch', 'New branch')}
              </TabsTrigger>
              <TabsTrigger
                data-testid="git-new-session-mode-plain"
                value="plain"
                disabled={busy}
                className="flex-1 justify-center"
              >
                {t('git.ui.noBranch', 'No branch')}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="existing" className="flex flex-col gap-2">
              <p className="text-base font-medium">{t('git.ui.branch', 'Branch')}</p>
              <Input
                data-testid="git-new-session-branch-search"
                aria-label={t('git.ui.findABranch', 'Find a branch')}
                placeholder={t('git.ui.findABranch', 'Find a branch')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                disabled={busy}
              />
              <fieldset
                aria-label={t('git.ui.branches', 'Branches')}
                className="max-h-64 min-w-0 overflow-y-auto rounded-md border border-po-border-soft bg-po-bg p-1"
              >
                {options.length === 0 ? (
                  <p className="px-3 py-2 text-sm text-po-dim">
                    {t('git.ui.noMatchingBranches', 'No matching branches')}
                  </p>
                ) : null}
                {options.map((branch, index) => (
                  <div key={branch.key}>
                    {branch.remote !== undefined && (index === 0 || options[index - 1]?.remote === undefined) ? (
                      <p className="mt-1 border-t border-po-border-soft px-3 pt-2 text-sm text-po-dim">
                        {t('git.ui.remoteBranches', 'Remote branches')}
                      </p>
                    ) : null}
                    <div className="flex min-w-0 items-start gap-1">
                      <button
                        data-testid="git-new-session-branch-option"
                        data-branch={branch.name}
                        data-remote={branch.remote}
                        aria-pressed={form.selected?.key === branch.key}
                        disabled={branch.busyAt !== undefined || busy}
                        onClick={() => update({ selected: branch })}
                        className={`flex min-w-0 flex-1 flex-col gap-1 rounded px-3 py-2 text-left text-base disabled:cursor-not-allowed disabled:opacity-50 ${form.selected?.key === branch.key ? 'bg-po-tint-green text-po-green' : 'text-po-text'}`}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="font-mono break-all">
                            {branch.remote === undefined ? branch.name : `${branch.remote}/${branch.name}`}
                          </span>
                          {form.selected?.key === branch.key ? <CheckIcon className="size-4 shrink-0" /> : null}
                        </span>
                        {branch.busyAt !== undefined ? (
                          <span className="truncate text-sm text-po-dim" title={branch.busyAt}>
                            {busyNote(t, branch.busyAt, workspaceRoot)}
                          </span>
                        ) : branch.current ? (
                          <span className="text-sm text-po-dim">{t('git.ui.current', 'Current')}</span>
                        ) : null}
                      </button>
                      {/* A menu whose every item would be disabled is a dead end, so it is left out. */}
                      {(branch.busyAt === undefined || onOpenBranchFolder === undefined) &&
                      (branch.remote !== undefined ||
                        branch.busyAt !== undefined ||
                        branch.current ||
                        onDeleteBranch === undefined) ? null : (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-md"
                              className="mt-1"
                              aria-label={t('git.branch.actionsFor', 'Actions for {branch}', {
                                branch: branch.remote === undefined ? branch.name : `${branch.remote}/${branch.name}`,
                              })}
                              disabled={busy}
                            >
                              <KebabIcon className="size-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent>
                            <DropdownMenuItem
                              disabled={branch.busyAt === undefined || onOpenBranchFolder === undefined}
                              title={
                                branch.busyAt === undefined
                                  ? t(
                                      'git.ui.thisBranchHasNoCheckedOutFolder',
                                      'This branch has no checked-out folder.',
                                    )
                                  : branch.busyAt
                              }
                              onSelect={() => onOpenBranchFolder?.(branch.name)}
                            >
                              <FolderIcon className="size-4" />
                              {t('git.ui.openFolder', 'Open folder')}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              disabled={
                                branch.remote !== undefined ||
                                branch.busyAt !== undefined ||
                                branch.current ||
                                onDeleteBranch === undefined
                              }
                              title={
                                branch.remote !== undefined
                                  ? t(
                                      'git.ui.onlyLocalBranchesCanBeDeletedHere',
                                      'Only local branches can be deleted here.',
                                    )
                                  : branch.busyAt !== undefined || branch.current
                                    ? t(
                                        'git.ui.closeThisBranchSWorktreeBeforeDeletingIt',
                                        'Close this branch’s worktree before deleting it.',
                                      )
                                    : undefined
                              }
                              onSelect={() => setDeleting(branch)}
                            >
                              <TrashIcon className="size-4" />
                              {t('git.ui.deleteBranch', 'Delete branch')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  </div>
                ))}
              </fieldset>
              {options.length >= MAX_LISTED ? (
                <p data-testid="git-new-session-branch-cap" className="text-sm text-po-dim">
                  {t('git.ui.showingFirstBranches', 'Showing the first {count} branches. Type to narrow the list.', {
                    count: MAX_LISTED,
                  })}
                </p>
              ) : null}
              {deleting !== undefined ? (
                <fieldset
                  aria-label={t('git.ui.confirmBranchDeletion', 'Confirm branch deletion')}
                  className="flex flex-col gap-3 rounded-md border border-po-edge-red bg-po-tint-red p-3"
                >
                  <p className="text-sm text-po-text">
                    {t('git.ui.deleteLocalBranch', 'Delete local branch')}{' '}
                    <span className="font-mono break-all">{deleting.name}</span>
                    {t(
                      'git.ui.gitWillRefuseIfItContainsUnmergedCommitsNoWorktreeOrRemoteBranchWillBeRemoved',
                      '? Git will refuse if it contains unmerged commits. No worktree or remote branch will be removed.',
                    )}
                  </p>
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" disabled={busy} onClick={() => setDeleting(undefined)}>
                      {t('git.ui.cancelDeletion', 'Cancel deletion')}
                    </Button>
                    <Button
                      variant="danger-outline"
                      disabled={busy}
                      onClick={async () => {
                        if (busy || onDeleteBranch === undefined) return;
                        if (await onDeleteBranch(deleting.name)) {
                          if (form.selected?.key === deleting.key) update({ selected: undefined });
                          setDeleting(undefined);
                        }
                      }}
                    >
                      {t('git.ui.deleteBranch', 'Delete branch')}
                    </Button>
                  </div>
                </fieldset>
              ) : null}
            </TabsContent>
            <TabsContent value="new" className="flex flex-col gap-4">
              <Field label={t('git.ui.branchName', 'Branch name')}>
                <Input
                  data-testid="git-new-session-new-branch"
                  aria-label={t('git.ui.branchName', 'Branch name')}
                  // no-untranslated-jsx: ignore - Literal Git branch-name example.
                  placeholder="feature/my-change"
                  className="font-mono"
                  value={form.newBranch}
                  onChange={(event) => update({ newBranch: event.target.value })}
                  disabled={busy}
                />
              </Field>
              <Field label={t('git.ui.from', 'From')}>
                <Select
                  value={form.baseRef || branches?.defaultBase || ''}
                  onValueChange={(baseRef) => update({ baseRef })}
                  disabled={busy}
                >
                  <SelectTrigger
                    data-testid="git-new-session-base"
                    aria-label={t('git.ui.from', 'From')}
                    className="font-mono"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {bases.map((base) => (
                      <SelectItem key={base} value={base}>
                        {base}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </TabsContent>
            <TabsContent value="plain">
              <p className="text-base text-po-dim">
                {t(
                  'git.ui.startInThisWorkspaceFolderWithoutCreatingAWorktree',
                  'Start in this workspace folder, without creating a worktree.',
                )}
              </p>
            </TabsContent>
          </Tabs>
        )}
        <Field
          label={
            <>
              {t('git.ui.name', 'Name')}{' '}
              <span className="text-sm text-po-dim">
                {mode === 'plain'
                  ? t('git.ui.optionalHint', '(optional)')
                  : t('git.ui.hintoptionalDefaultsToTheBranch', '(optional, defaults to the branch)')}
              </span>
            </>
          }
        >
          <Input
            data-testid="new-session-name"
            aria-label={t('git.ui.sessionName', 'Session name')}
            placeholder={t('git.ui.sessionName', 'Session name')}
            value={form.name}
            onChange={(event) => update({ name: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit();
            }}
            disabled={busy}
          />
        </Field>
        {mode !== 'plain' && sparseCheckout !== undefined ? (
          <Field label={t('git.ui.sparseCheckout', 'Sparse checkout')}>
            <Select
              value={sparseCheckout.defaultSparseProfile ?? form.sparseProfile ?? 'full'}
              onValueChange={(sparseProfile) => update({ sparseProfile })}
              disabled={busy || sparseCheckout.defaultSparseProfile !== undefined}
            >
              <SelectTrigger aria-label={t('git.ui.sparseCheckout', 'Sparse checkout')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {sparseOptions(sparseCheckout).map((profile) => (
                  <SelectItem key={profile} value={profile}>
                    {profile === 'full' ? t('git.ui.fullCheckout', 'Full checkout') : profile}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {sparseCheckout.defaultSparseProfile === undefined ? null : (
              <span className="text-sm text-po-dim">{t('git.ui.workspaceSparseDefault', 'Set by this workspace')}</span>
            )}
          </Field>
        ) : null}
        {profileCatalog === undefined ? null : (
          <ProfilePicker
            profiles={profileCatalog.profiles}
            status={profileCatalog.status}
            defaultProfile={profileCatalog.defaultProfile}
            value={form.profile}
            onChange={(profile) => update({ profile })}
            disabled={busy}
          />
        )}
        {mode !== 'plain' ? (
          <p data-testid="new-session-hint" className="text-sm leading-relaxed text-po-dim">
            {(loading ? undefined : problem) ??
              t(
                'git.ui.runsInItsOwnWorktreeSoThisCheckoutStaysAsItIs',
                'Runs in its own worktree, so this checkout stays as it is.',
              )}
          </p>
        ) : null}
        {riftMissing ? (
          <div
            data-testid="rift-install-notice"
            role="alert"
            className="flex flex-col gap-2 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-3 py-3 text-sm text-po-hi"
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
        ) : error ? (
          <p
            data-testid="new-session-error"
            role="alert"
            className="rounded-md border border-po-edge-red bg-po-tint-red p-3 text-sm text-po-red"
          >
            {error}
          </p>
        ) : null}
      </div>
      <footer className="flex items-center justify-between border-t border-po-border-soft px-6 py-4">
        <Button data-testid="new-session-cancel" variant="ghost" disabled={busy} onClick={onClose}>
          {t('git.ui.cancel', 'Cancel')}
        </Button>
        <Button
          data-testid="new-session-create"
          variant="primary"
          title={problem}
          disabled={busy || loading || deleting !== undefined || problem !== undefined}
          onClick={submit}
        >
          {busy
            ? mode === 'plain'
              ? t('git.ui.creatingSessionPending', 'Creating session...')
              : t('git.ui.creatingWorktreePending', 'Creating worktree...')
            : riftMissing
              ? t('git.ui.tryAgain', 'Try again')
              : t('git.ui.createSession', 'Create session')}
        </Button>
      </footer>
    </section>
  );
}

function errorOf(body: unknown, status: number): string {
  return typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error
    : t('git.request.status', 'The cockpit answered {status}.', { status });
}

/**
 * The new-session dialog when git is installed: a worktree on an existing or a
 * new branch, or a plain session in the workspace root. A worktree session
 * starts at the top level of the rail, with no parent.
 */
export function GitNewSessionDialog({ newSession }: WebPluginSlotProps) {
  const t = useT();
  const [branches, setBranches] = useState<GitBranchesResponse | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [riftMissing, setRiftMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const workspaceId = newSession?.workspaceId;
  // Hosts may rebuild requestWithStepUp every render; an effect event keeps the fetch from restarting forever.
  const request = useEffectEvent((input: string) => newSession?.requestWithStepUp(input));
  // Only offered when the host can list profiles. Never chosen for the person, and never remembered.
  const profileCatalog = useProfileCatalog(workspaceId ?? '', newSession?.loadProfiles);

  useEffect(() => {
    if (workspaceId === undefined) return;
    let stale = false;
    const url = api.workspace(workspaceId).branches.url();
    void request(url)
      ?.then(async (response) => {
        const body: unknown = await response.json().catch(() => undefined);
        if (stale) return;
        if (!response.ok) {
          setLoadError(errorOf(body, response.status));
          return;
        }
        const loaded = body as GitBranchesResponse;
        setBranches(loaded);
      })
      .catch(() => {
        if (!stale) setLoadError(t('git.ui.theBranchesCouldNotBeLoaded', 'The branches could not be loaded.'));
      });
    return () => {
      stale = true;
    };
  }, [workspaceId, t]);

  if (newSession === undefined) return null;

  const submit = async (shown: NewSessionFormState): Promise<void> => {
    if (busy || formProblem(t, shown) !== undefined) return;
    // Start with the profile the picker showed, not one a later default change would pick.
    const state = profileCatalog
      ? {
          ...shown,
          profile: launchProfileChoice(shown.profile, profileCatalog.profiles, profileCatalog.defaultProfile),
        }
      : shown;
    setBusy(true);
    setError('');
    setRiftMissing(false);
    const body = createRequest(state);
    let failure: string | undefined;
    try {
      if (body === undefined) {
        failure = await newSession.createPlain(state.name, launchSelection(state));
      } else {
        const response = await newSession.requestWithStepUp(api.workspace(newSession.workspaceId).createSession.url(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const answer: unknown = await response.json().catch(() => undefined);
        failure = response.ok
          ? await newSession.openCreated((answer as GitSessionCreated).sessionId)
          : errorOf(answer, response.status);
        setRiftMissing(!response.ok && (answer as { code?: unknown } | undefined)?.code === 'rift_missing');
      }
    } catch {
      failure = t('git.ui.theCockpitIsUnreachable', 'The cockpit is unreachable.');
    }
    if (failure === undefined) return;
    setError(failure);
    setBusy(false);
  };

  const branchAction = async (branch: string, action: 'delete' | 'open'): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError('');
    setRiftMissing(false);
    try {
      const workspace = api.workspace(newSession.workspaceId);
      const response = await newSession.requestWithStepUp(
        action === 'delete' ? workspace.deleteBranch.url() : workspace.openBranchFolder.url(),
        {
          method: action === 'delete' ? 'DELETE' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branch }),
        },
      );
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        setError(errorOf(body, response.status));
        return false;
      }
      if (action === 'delete') {
        setBranches((current) =>
          current === null ? null : { ...current, local: current.local.filter((item) => item.name !== branch) },
        );
      }
      return true;
    } catch {
      setError(t('git.ui.theCockpitIsUnreachable', 'The cockpit is unreachable.'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) newSession.close();
      }}
    >
      <DialogContent width="md" className="overflow-y-auto p-0" aria-describedby={undefined}>
        <DialogTitle className="sr-only">{t('git.ui.newSession', 'New session')}</DialogTitle>
        <GitNewSessionDialogView
          key={newSession.workspaceId}
          workspaceRoot={newSession.workspaceRoot}
          branches={branches}
          loadError={loadError}
          busy={busy}
          error={error}
          riftMissing={riftMissing}
          profileCatalog={profileCatalog}
          onClose={newSession.close}
          onCreate={(state) => void submit(state)}
          onDeleteBranch={(branch) => branchAction(branch, 'delete')}
          onOpenBranchFolder={(branch) => void branchAction(branch, 'open')}
        />
      </DialogContent>
    </Dialog>
  );
}
