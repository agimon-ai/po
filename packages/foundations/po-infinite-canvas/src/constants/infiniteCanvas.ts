/** Every canvas board file ends with this suffix, in the workspace and in the session artifact folder. */
export const CANVAS_FILE_SUFFIX = '.canvas.json';
/** Session artifact references start with this prefix, matching Author's spelling. */
export const CANVAS_ARTIFACT_PREFIX = 'artifact:';
/** Session temporary references start with this prefix, matching Po's temporary file links. */
export const CANVAS_TEMPORARY_PREFIX = 'temporary:';
/** A node reference path never exceeds this many characters. */
export const CANVAS_MAX_REFERENCE_LENGTH = 1024;
/** Space references start with this prefix and name the space before the first slash. */
export const CANVAS_SPACE_PREFIX = '@space:';
/** The Author canvas type `*.canvas.json` files open as. */
export const INFINITE_CANVAS_TYPE = 'infinite-canvas';
/** The session API mount under `/plugins/`. */
export const INFINITE_CANVAS_API_BASE_PATH = 'infinite-canvas';
/** Direct event and channel frame announcing a saved board: `{ path, sha256 }`. */
export const INFINITE_CANVAS_CHANGED_EVENT = 'infinite_canvas_changed';
/** The code-mode namespace name and the package that registers it. */
export const CANVAS_NAMESPACE_NAME = 'canvas';
export const CANVAS_PACKAGE_NAME = '@agimon-ai/po-infinite-canvas';
/** At most this many node previews per call. */
export const CANVAS_MAX_PREVIEW_NODES = 50;
/** Each node preview gets this long before it answers `unavailable`. */
export const CANVAS_PREVIEW_TIMEOUT_MS = 10_000;
/** Node previews rendered at once. */
export const CANVAS_PREVIEW_CONCURRENCY = 8;
/** A note card holds at most this many characters, in the file and in the editor. */
export const CANVAS_MAX_NOTE_LENGTH = 4000;
/** Where a new board goes when `config.yaml` sets no `canvas.directory`. */
export const CANVAS_DEFAULT_DIRECTORY = 'artifact:canvas';
/** The title a new board starts with when the person gives none. */
export const CANVAS_UNTITLED_TITLE = 'Untitled board';
