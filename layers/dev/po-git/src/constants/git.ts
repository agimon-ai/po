export const COMMAND_NAME = 'po-git';
export const COMMAND_DESCRIPTION = 'Show git worktrees owned by this session';
/** The package API base path; the cockpit mounts it at /api/workspaces/<id>/plugins/git. */
export const GIT_API_BASE_PATH = 'git';
/** Workspace-mounted routes behind the new-session dialog. */
export const GIT_BRANCHES_PATH = '/branches';
export const GIT_SESSIONS_PATH = '/sessions';
/** Workspace-mounted: that workspace's remote auth for manual pull, push and rebase. */
export const GIT_AUTH_PATH = '/auth';
/** Session-mounted: the session's change against its base, and one file's hunks. */
export const GIT_REVIEW_PATH = '/review';
export const GIT_REVIEW_FILE_PATH = '/review/file';
/** Repository file, relative to the checkout root, whose `setup` commands run in every new worktree. */
export const WORKTREE_CONFIG_FILE = '.po/worktree.yaml';
/** Trusted same-host setup handoff, consumed before starting the child session's runner. */
export const WORKTREE_SETUP_EVENT = 'git_worktree_setup';
export const WORKTREE_SETUP_RUNNER = 'worktree-setup';
/** A missing or slow receiver is unconfirmed, never permission to retry a shell command. */
export const WORKTREE_SETUP_TIMEOUT_MS = 3000;
/** Installs the rift CLI. Shown to the person to copy, and named in the error an agent reads. */
export const RIFT_INSTALL_COMMAND = 'npm install -g rift-snapshot';
