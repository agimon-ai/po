/** The hub channel frame carrying one session's running and recently finished background scripts. */
export const CODEMODE_BACKGROUND_TYPE = 'codemode_background';

/** The slash command the page sends to stop one background script. */
export const CODEMODE_STOP_COMMAND = 'background-scripts-stop';

/** Session HTTP API mount segment for background script inspection. */
export const CODEMODE_API_BASE_PATH = 'codemode';

export const SCRIPT_ID_PARAM = 'scriptId';
export const SCRIPT_REV_PARAM = 'rev';

/** How long a terminal script snapshot stays inspectable in memory (10 minutes). */
export const RECENT_SCRIPT_TTL_MS = 600_000;

/** Maximum in-memory inspector snapshots retained per session across reporting and terminal scripts. */
export const MAX_INSPECTOR_SNAPSHOTS = 10;

/** Hard UTF-8 byte ceiling for HTTP 200 script inspection responses (192 KiB). */
export const MAX_INSPECT_RESPONSE_BYTES = 196_608;
