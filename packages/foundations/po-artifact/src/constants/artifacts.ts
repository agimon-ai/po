export const ARTIFACT_DIRECTORY = 'po-artifacts';
/** The admitted environment value naming one session's pinned artifact folder; absent means the default location. */
export const SESSION_ARTIFACT_DIR_ENV = 'PO_SESSION_ARTIFACT_DIR';
/** The Personal space's folder (the old host shelf), a sibling of ARTIFACT_DIRECTORY so session discovery skips it. */
export const HOST_ARTIFACT_DIRECTORY = 'po-host-artifacts';
/** The admitted environment value a sandbox uses to name its mounted Personal space folder. */
export const HOST_ARTIFACTS_ENV = 'PO_HOST_ARTIFACTS_DIR';
/** The older `@artifact:host/<path>` means `@space:personal/<path>`; any other `@artifact:<path>` is session-local. */
export const HOST_ARTIFACT_PREFIX = 'host/';
export const ARTIFACTS_SERVICE = 'po/artifacts';
/** Workflow's registry home and its run folders; both hold engine state beside output, so workflow decides each path. */
export const WORKFLOW_ARTIFACT_DIRECTORIES: readonly string[] = ['workflow', 'workflows'];
/** Autocompact mirrors compaction history here; the recent-artifacts card leaves it out. */
export const COMPACTION_ARTIFACT_DIRECTORY = 'compaction';
export const MAX_PREVIEW_BYTES = 1024 * 1024;
/** Tool calls finish in bursts: the first one opens this window and one scan at its end covers them all. */
export const ARTIFACT_SCAN_DEBOUNCE_MS = 1000;
/** How long a parent keeps reading a child's artifacts after the child is removed. The files stay until the purge. */
export const LINK_AFTER_REMOVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_LINKED_SESSIONS = 50;
/** Session temp trimming runs on agent_settled at most this often. */
export const TEMP_TRIM_INTERVAL_MS = 10 * 60 * 1000;
/** Temp files ranked past TEMP_TRIM_KEEP by last-modified time are removed once idle this long. */
export const TEMP_TRIM_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** The most recently modified temp files, always kept. */
export const TEMP_TRIM_KEEP = 20;
/** Hard cap on temp files kept across the whole session temp tree, regardless of age. */
export const TEMP_TRIM_MAX = 50;
/** Top-level temp folders that prune themselves and hold live state. */
export const TEMP_TRIM_SKIP: readonly string[] = ['po-runner'];
/** How the Artifacts face lists a session temporary file a section claims, apart from an artifact of the same path. */
export const TEMPORARY_ARTIFACT_PREFIX = 'temporary:';

export const ARTIFACT_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/vnd.microsoft.icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
};
