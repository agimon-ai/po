export const AUTHOR_PACKAGE_SOURCE = '@agimon-ai/po-author';
export const AUTHOR_FILE_TAB_PREFIX = 'author-file-';
export const AUTHOR_DESCRIBE_TOOL_NAME = 'describe_author_tools' as const;
export const AUTHOR_USE_TOOL_NAME = 'use_author_tools' as const;
export const AUTHOR_FACADE_TOOL_NAMES = [AUTHOR_DESCRIBE_TOOL_NAME, AUTHOR_USE_TOOL_NAME] as const;
/** Names a file in the session's artifact folder rather than the working tree. Artifacts open read-only. */
export const AUTHOR_ARTIFACT_PREFIX = 'artifact:';
/** Names a file in the session's temporary folder for read-only previews and Canvas cards. */
export const AUTHOR_TEMPORARY_PREFIX = 'temporary:';
/** Names a file in a host Space (`space:<spaceId>/<relativePath>`). Writable when the Space grants writeFiles. */
export const AUTHOR_SPACE_PREFIX = 'space:';
