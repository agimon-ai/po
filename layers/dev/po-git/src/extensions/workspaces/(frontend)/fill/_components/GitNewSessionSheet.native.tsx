import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  CodeBlock,
  fontOf,
  Input,
  Label,
  ListRow,
  SegmentedControl,
  Select,
  SheetBody,
  SheetHeader,
  SheetTitle,
  Spinner,
} from '@agimon-ai/po-native-components';
import { useEffect, useEffectEvent, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { api } from '../../../../../../generated/client.native';
import { RIFT_INSTALL_COMMAND } from '../../../../../constants/git';
import type { GitBranchesResponse, GitSessionCreated } from '../../../../../types/gitSessions';
import {
  sparseOptions,
  baseOptions,
  branchOptions,
  busyNote,
  defaultSessionMode,
  createRequest,
  folderName,
  formProblem,
  MAX_LISTED,
  type NewSessionFormState,
  type NewSessionMode,
} from '../../_lib/newSessionForm';

export interface GitNewSessionSheetViewProps {
  workspaceRoot: string;
  branches: GitBranchesResponse | null;
  loadError?: string;
  initialForm?: Partial<NewSessionFormState>;
  busy?: boolean;
  error?: string;
  /** The create failed because the repository uses Rift and its CLI is missing. */
  riftMissing?: boolean;
  /** Target composition only until rendered approval; production does not supply this yet. */
  sparseCheckout?: Pick<GitBranchesResponse, 'sparseProfiles' | 'defaultSparseProfile'>;
  onCreate: (form: NewSessionFormState) => void;
}

/** The native twin of GitNewSessionDialogView: the same form state and checks, in sheet parts. */
export function GitNewSessionSheetView({
  workspaceRoot,
  branches,
  loadError = '',
  initialForm,
  busy = false,
  error = '',
  riftMissing = false,
  sparseCheckout,
  onCreate,
}: GitNewSessionSheetViewProps) {
  const t = useT();
  const MODES = [
    { value: 'existing', label: t('git.ui.existing', 'Existing') },
    { value: 'new', label: t('git.ui.newBranch', 'New branch') },
    { value: 'plain', label: t('git.ui.noBranch', 'No branch') },
  ] as const;
  const [form, setForm] = useState<NewSessionFormState>({
    mode: 'existing',
    newBranch: '',
    baseRef: '',
    name: '',
    ...initialForm,
  });
  const [query, setQuery] = useState('');
  // Until the person picks a kind, the default follows the loaded branches: `new` when none can be checked out.
  const [modeChosen, setModeChosen] = useState(initialForm?.mode !== undefined);
  const ready = branches?.repository === true && loadError === '';
  const loading = branches === null && loadError === '';
  const mode = ready || loading ? (modeChosen ? form.mode : defaultSessionMode(branches)) : 'plain';
  const state = { ...form, mode, baseRef: form.baseRef || branches?.defaultBase || '' };
  const problem = formProblem(t, state);
  const update = (patch: Partial<NewSessionFormState>): void => setForm((current) => ({ ...current, ...patch }));
  const options = branches === null ? [] : branchOptions(branches, query);
  const bases = branches === null ? [] : baseOptions(branches);
  return (
    <>
      <SheetHeader>
        <SheetTitle>{t('git.ui.newSession', 'New session')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.body}>
        <Text
          style={styles.root}
          numberOfLines={1}
          accessibilityLabel={t('git.session.workspace', 'Workspace {path}', { path: workspaceRoot })}
        >
          {folderName(workspaceRoot)}
        </Text>
        {!ready ? (
          <View style={styles.loading}>
            {loading ? <Spinner /> : null}
            <Text testID="git-new-session-plain-note" style={styles.dim}>
              {loading
                ? t('git.ui.readingBranchesPending', 'Reading branches...')
                : loadError ||
                  t(
                    'git.ui.thisWorkspaceIsNotAGitCheckoutStartAPlainSessionInThisFolder',
                    'This workspace is not a git checkout. Start a plain session in this folder.',
                  )}
            </Text>
          </View>
        ) : (
          <>
            <SegmentedControl
              accessibilityLabel={t('git.ui.sessionKind', 'Session kind')}
              options={MODES}
              value={mode}
              disabled={busy}
              onValueChange={(value) => {
                setModeChosen(true);
                update({ mode: value as NewSessionMode });
              }}
            />
            {mode === 'existing' ? (
              <View style={styles.field}>
                <Label>{t('git.ui.branch', 'Branch')}</Label>
                <Input
                  testID="git-new-session-branch-search"
                  accessibilityLabel={t('git.ui.findABranch', 'Find a branch')}
                  placeholder={t('git.ui.findABranch', 'Find a branch')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={query}
                  onChangeText={setQuery}
                  disabled={busy}
                />
                <ScrollView
                  style={styles.list}
                  nestedScrollEnabled
                  accessibilityLabel={t('git.ui.branches', 'Branches')}
                >
                  {options.length === 0 ? (
                    <Text style={[styles.dim, styles.pad]}>
                      {t('git.ui.noMatchingBranches', 'No matching branches')}
                    </Text>
                  ) : null}
                  {options.map((branch, index) => (
                    <View key={branch.key}>
                      {branch.remote !== undefined && (index === 0 || options[index - 1]?.remote === undefined) ? (
                        <Text style={[styles.dim, styles.pad, styles.divider]}>
                          {t('git.ui.remoteBranches', 'Remote branches')}
                        </Text>
                      ) : null}
                      <ListRow
                        title={
                          <Text style={styles.mono} numberOfLines={1} ellipsizeMode="middle">
                            {branch.remote === undefined ? branch.name : `${branch.remote}/${branch.name}`}
                          </Text>
                        }
                        description={
                          branch.busyAt !== undefined ? (
                            <Text style={styles.dim} numberOfLines={1}>
                              {busyNote(t, branch.busyAt, workspaceRoot)}
                            </Text>
                          ) : branch.current ? (
                            t('git.ui.current', 'Current')
                          ) : undefined
                        }
                        trailing={form.selected?.key === branch.key ? <CheckIcon size={16} color="green" /> : undefined}
                        selected={form.selected?.key === branch.key}
                        disabled={branch.busyAt !== undefined || busy}
                        disclosure={false}
                        style={index > 0 && styles.divider}
                        onPress={() => update({ selected: branch })}
                      />
                    </View>
                  ))}
                </ScrollView>
                {options.length >= MAX_LISTED ? (
                  <Text testID="git-new-session-branch-cap" style={styles.dim}>
                    {t('git.ui.showingFirstBranches', 'Showing the first {count} branches. Type to narrow the list.', {
                      count: MAX_LISTED,
                    })}
                  </Text>
                ) : null}
              </View>
            ) : mode === 'new' ? (
              <>
                <View style={styles.field}>
                  <Label>{t('git.ui.branchName', 'Branch name')}</Label>
                  <Input
                    testID="git-new-session-new-branch"
                    accessibilityLabel={t('git.ui.branchName', 'Branch name')}
                    // no-untranslated-jsx: ignore - Literal Git branch-name example.
                    placeholder="feature/my-change"
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.mono}
                    value={form.newBranch}
                    onChangeText={(newBranch) => update({ newBranch })}
                    disabled={busy}
                  />
                </View>
                <View style={styles.field}>
                  <Label>{t('git.ui.from', 'From')}</Label>
                  <Select
                    title={t('git.ui.from', 'From')}
                    value={state.baseRef}
                    onValueChange={(baseRef) => update({ baseRef })}
                    disabled={busy}
                    options={bases.map((base) => ({ value: base, label: base }))}
                    placeholder={t('git.ui.currentBranch', 'Current branch')}
                    searchPlaceholder={t('git.ui.findABranch', 'Find a branch')}
                  />
                </View>
              </>
            ) : (
              <Text style={styles.dim}>
                {t(
                  'git.ui.startInThisWorkspaceFolderWithoutCreatingAWorktree',
                  'Start in this workspace folder, without creating a worktree.',
                )}
              </Text>
            )}
          </>
        )}
        <View style={styles.field}>
          <Label>{t('git.ui.name', 'Name')}</Label>
          <Input
            testID="new-session-name"
            accessibilityLabel={t('git.ui.sessionName', 'Session name')}
            placeholder={
              mode === 'plain'
                ? t('git.ui.optional', 'Optional')
                : t('git.ui.optionalDefaultsToTheBranch', 'Optional, defaults to the branch')
            }
            value={form.name}
            onChangeText={(name) => update({ name })}
            disabled={busy}
          />
        </View>
        {mode !== 'plain' && sparseCheckout !== undefined ? (
          <View style={styles.field}>
            <Label>{t('git.ui.sparseCheckout', 'Sparse checkout')}</Label>
            <Select
              title={t('git.ui.sparseCheckout', 'Sparse checkout')}
              value={sparseCheckout.defaultSparseProfile ?? form.sparseProfile ?? 'full'}
              onValueChange={(sparseProfile) => update({ sparseProfile })}
              disabled={busy || sparseCheckout.defaultSparseProfile !== undefined}
              options={sparseOptions(sparseCheckout).map((profile) => ({
                value: profile,
                label: profile === 'full' ? t('git.ui.fullCheckout', 'Full checkout') : profile,
              }))}
            />
            {sparseCheckout.defaultSparseProfile === undefined ? null : (
              <Text style={styles.dim}>{t('git.ui.workspaceSparseDefault', 'Set by this workspace')}</Text>
            )}
          </View>
        ) : null}
        {mode !== 'plain' ? (
          <Text testID="new-session-hint" style={styles.dim}>
            {(loading ? undefined : problem) ??
              t(
                'git.ui.runsInItsOwnWorktreeSoThisCheckoutStaysAsItIs',
                'Runs in its own worktree, so this checkout stays as it is.',
              )}
          </Text>
        ) : null}
        {riftMissing ? (
          <View testID="rift-install-notice" style={styles.notice} accessibilityRole="alert">
            <Text style={styles.noticeText}>
              {t(
                'git.ui.thisRepositoryUsesRiftAndItsCLIIsNotInstalledHereRunTheseInTheRepositoryRootThenTryAgain',
                'This repository uses Rift, and its CLI is not installed here. Run these in the repository root, then try again.',
              )}
            </Text>
            <CodeBlock text={`${RIFT_INSTALL_COMMAND}\nrift init`} language="bash" />
          </View>
        ) : error ? (
          <Text testID="new-session-error" style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        <Button
          testID="new-session-create"
          variant="primary"
          size="lg"
          loading={busy}
          loadingLabel={
            mode === 'plain'
              ? t('git.ui.creatingSession', 'Creating session')
              : t('git.ui.creatingWorktree', 'Creating worktree')
          }
          disabled={loading || problem !== undefined}
          accessibilityHint={problem}
          onPress={() => onCreate(state)}
        >
          {riftMissing ? t('git.ui.tryAgain', 'Try again') : t('git.ui.createSession', 'Create session')}
        </Button>
      </SheetBody>
    </>
  );
}

function errorOf(body: unknown, status: number): string {
  return typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error
    : t('git.request.status', 'The cockpit answered {status}.', { status });
}

/** The native new-session sheet when git is installed; mirrors GitNewSessionDialog's calls. */
export function GitNewSessionSheet({ newSession }: WebPluginSlotProps) {
  const t = useT();
  const [branches, setBranches] = useState<GitBranchesResponse | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [riftMissing, setRiftMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const workspaceId = newSession?.workspaceId;
  // Hosts may rebuild requestWithStepUp every render; an effect event keeps the fetch from restarting forever.
  const request = useEffectEvent((input: string) => newSession?.requestWithStepUp(input));

  useEffect(() => {
    if (workspaceId === undefined) return;
    let stale = false;
    void request(api.workspace(workspaceId).branches.url())
      ?.then(async (response) => {
        const body: unknown = await response.json().catch(() => undefined);
        if (stale) return;
        if (!response.ok) setLoadError(errorOf(body, response.status));
        else setBranches(body as GitBranchesResponse);
      })
      .catch(() => {
        if (!stale) setLoadError(t('git.ui.theBranchesCouldNotBeLoaded', 'The branches could not be loaded.'));
      });
    return () => {
      stale = true;
    };
  }, [workspaceId, t]);

  if (newSession === undefined) return null;

  const submit = async (state: NewSessionFormState): Promise<void> => {
    if (busy || formProblem(t, state) !== undefined) return;
    setBusy(true);
    setError('');
    setRiftMissing(false);
    const body = createRequest(state);
    let failure: string | undefined;
    try {
      if (body === undefined) {
        failure = await newSession.createPlain(state.name);
      } else {
        const response = await newSession.requestWithStepUp(api.workspace(newSession.workspaceId).createSession.url(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const answer: unknown = await response.json().catch(() => undefined);
        setRiftMissing(!response.ok && (answer as { code?: unknown } | undefined)?.code === 'rift_missing');
        failure = response.ok
          ? await newSession.openCreated((answer as GitSessionCreated).sessionId)
          : errorOf(answer, response.status);
      }
    } catch {
      failure = t('git.ui.theCockpitIsUnreachable', 'The cockpit is unreachable.');
    }
    if (failure === undefined) return;
    setError(failure);
    setBusy(false);
  };

  return (
    <GitNewSessionSheetView
      workspaceRoot={newSession.workspaceRoot}
      branches={branches}
      loadError={loadError}
      busy={busy}
      error={error}
      riftMissing={riftMissing}
      onCreate={(state) => void submit(state)}
    />
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const mono = fontOf(theme.fontFamily.mono);
  return {
    body: { gap: theme.spacing(4) },
    loading: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    notice: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors['edge-magenta'],
      backgroundColor: theme.colors['tint-magenta'],
    },
    noticeText: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.hi,
    },
    root: {
      fontFamily: mono,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
    field: { gap: theme.spacing(1.5) },
    dim: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
    },
    error: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.red,
    },
    mono: {
      fontFamily: mono,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      color: theme.colors.hi,
    },
    list: {
      // A repository can hold hundreds of branches; the list scrolls inside the sheet instead of stretching it.
      // Three and a half rows: the cut row says there is more, and the rest of the form stays on screen.
      maxHeight: 156,
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    pad: { paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(2) },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
  };
});
