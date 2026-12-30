import type {
  GitBranches,
  GitBranchesResponse,
  GitSessionCreateRequest,
  GitSessionSelection,
} from '../../../../types/gitSessions';

export type NewSessionMode = 'existing' | 'new' | 'plain';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

/** One row of the branch picker: a local branch, or a remote-only one. */
export interface BranchOption {
  key: string;
  name: string;
  remote?: string;
  current: boolean;
  /** Set when the branch is checked out elsewhere and cannot get a second worktree. */
  busyAt?: string;
}

export interface NewSessionFormState {
  mode: NewSessionMode;
  /** The picked existing branch. */
  selected?: BranchOption;
  newBranch: string;
  baseRef: string;
  name: string;
  /** Undefined until a profile is chosen, so a workspace default may apply; null is an explicit No profile. */
  profile?: string | null | undefined;
  /** Checkout content, independent of the launch profile. */
  sparseProfile?: string | undefined;
}

/** How many branch options a picker lists; a full list asks the person to narrow the search. */
export const MAX_LISTED = 200;

/** Full checkout is explicit; a locked default remains visible even if absent from the catalog. */
export function sparseOptions(
  branches: Pick<GitBranchesResponse, 'sparseProfiles' | 'defaultSparseProfile'>,
): string[] {
  return [
    ...new Set([
      'full',
      ...(branches.sparseProfiles ?? []),
      ...(branches.defaultSparseProfile === undefined ? [] : [branches.defaultSparseProfile]),
    ]),
  ];
}

/** The last segment of a path: enough to name a checkout without spelling out where it lives. */
export function folderName(path: string): string {
  return (
    path
      .split(/[\\/]/)
      .filter((part) => part !== '')
      .pop() ?? path
  );
}

/** Where a busy branch is checked out, short enough for one line. */
export function busyNote(t: Translate, busyAt: string, workspaceRoot: string): string {
  return busyAt === workspaceRoot
    ? t('git.ui.checkedOutHere', 'Checked out here')
    : t('git.branch.checkedOutIn', 'Checked out in {folder}', { folder: folderName(busyAt) });
}

/**
 * Local branches a session can take, then the checked-out ones, then remote-only ones, filtered by a
 * case-insensitive substring.
 */
export function branchOptions(branches: GitBranches, query: string): BranchOption[] {
  const needle = query.trim().toLowerCase();
  const matches = (text: string): boolean => needle === '' || text.toLowerCase().includes(needle);
  const local = branches.local
    .filter((branch) => matches(branch.name))
    .map((branch): BranchOption => ({
      key: `local:${branch.name}`,
      name: branch.name,
      current: branch.name === branches.current,
      ...(branch.checkedOutAt === undefined ? {} : { busyAt: branch.checkedOutAt }),
    }))
    .sort((a, b) => Number(a.busyAt !== undefined) - Number(b.busyAt !== undefined));
  const remote = branches.remote
    .filter((branch) => matches(`${branch.remote}/${branch.name}`))
    .map((branch) => ({
      key: `remote:${branch.remote}/${branch.name}`,
      name: branch.name,
      remote: branch.remote,
      current: false,
    }));
  return [...local, ...remote].slice(0, MAX_LISTED);
}

/** The kind a fresh form starts on: a new branch when no branch is free to check out. */
export function defaultSessionMode(branches: GitBranches | null): NewSessionMode {
  return branches !== null &&
    branches.remote.length === 0 &&
    branches.local.every((branch) => branch.checkedOutAt !== undefined)
    ? 'new'
    : 'existing';
}
/** Every base a new branch can start from: the default first, then remote-tracking names, then local branches. */
export function baseOptions(branches: GitBranches): string[] {
  const names = new Set([
    ...(branches.defaultBase === undefined ? [] : [branches.defaultBase]),
    ...branches.remote.map((branch) => `${branch.remote}/${branch.name}`),
    ...branches.local.map((branch) => branch.name),
  ]);
  return [...names];
}

/** Why the form cannot be submitted yet, or undefined when it can. */
export function formProblem(t: Translate, state: NewSessionFormState): string | undefined {
  if (state.mode === 'existing') {
    if (state.selected === undefined) return t('git.ui.pickABranch', 'Pick a branch.');
    if (state.selected.busyAt !== undefined)
      return t('git.branch.busyAt', 'That branch is checked out at {path}.', { path: state.selected.busyAt });
  }
  if (state.mode === 'new' && state.newBranch.trim() === '')
    return t('git.ui.nameTheNewBranch', 'Name the new branch.');
  return undefined;
}

/** The launch profile choice for any session kind, or undefined when none was made. */
export function launchSelection(state: NewSessionFormState): GitSessionSelection | undefined {
  return state.profile === undefined ? undefined : { profile: state.profile };
}

/** The worktree create request for the form, or undefined in plain mode. */
export function createRequest(
  state: NewSessionFormState,
  branches?: Pick<GitBranchesResponse, 'defaultSparseProfile'>,
): GitSessionCreateRequest | undefined {
  const name = state.name.trim();
  const chosen = launchSelection(state);
  const sparseProfile = branches?.defaultSparseProfile ?? state.sparseProfile;
  const named = {
    ...(sparseProfile === undefined ? {} : { sparseProfile }),
    ...(name === '' ? {} : { name }),
    ...(chosen === undefined ? {} : { selection: chosen }),
  };
  if (state.mode === 'existing' && state.selected !== undefined)
    return {
      mode: 'existing-branch',
      branch: state.selected.name,
      ...(state.selected.remote === undefined ? {} : { remote: state.selected.remote }),
      ...named,
    };
  if (state.mode === 'new') {
    const baseRef = state.baseRef.trim();
    return {
      mode: 'new-branch',
      branch: state.newBranch.trim(),
      ...(baseRef === '' ? {} : { baseRef }),
      ...named,
    };
  }
  return undefined;
}
