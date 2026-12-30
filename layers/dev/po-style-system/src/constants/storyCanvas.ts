/** The Author canvas type id, shared by the server registration and the browser fills. `story-preview` is a built-in Author kind, so a plugin type needs its own id. */
export const STORY_CANVAS_TYPE = 'story';

/** Story files the canvas opens, matching Author's built-in story-preview kind. Server and client both match with `STORY_PATH_PATTERN.test(path)` so they never drift. */
export const STORY_PATH_PATTERN = /\.stories\.(?:js|jsx|ts|tsx)$/iu;
