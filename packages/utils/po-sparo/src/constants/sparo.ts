/** Directory under the git common dir (shared) and under each worktree git dir (per checkout). */
export const SPARO_DIR_NAME = 'sparo';
export const STATE_FILE_NAME = 'state.json';
export const LOCK_DIR_NAME = 'lock';
export const CONFIG_BACKUP_FILE_NAME = 'config.pre-sparo';
export const STATE_VERSION = 1;

export const PNPM_LOCKFILE = 'pnpm-lock.yaml';
/** Profile name that skips sparse-checkout and keeps every file. */
export const FULL_PROFILE = 'full';

export const ROOT_IMPORTER = '.';
export const WORKTREE_CONFIG_KEY = 'extensions.worktreeConfig';
export const SPARSE_CHECKOUT_KEY = 'core.sparseCheckout';
export const GIT_TRUE = 'true';

export const LOCK_TIMEOUT_MS = 30_000;
export const LOCK_RETRY_MS = 100;

export const GIT_COMMAND = 'git';
export const PNPM_COMMAND = 'pnpm';
export const PNPM_INSTALL_ARGS: readonly string[] = ['install', '--frozen-lockfile', '--prefer-offline'];
export const LINK_PREFIX = 'link:';
