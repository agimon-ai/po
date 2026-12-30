export const PROFILE_MEMORY_STORE_SERVICE = 'po/profile-memory-store';

export const PROFILE_MEMORY_NAMESPACE_SOURCE = '@agimon-ai/po-profile';

export const PROFILE_MEMORY_DIRECTORY = 'profile-memory';
export const PROFILE_MEMORY_FILE = 'memory.sqlite';

export const MEMORY_TITLE_MAX = 256;
export const MEMORY_BODY_MAX = 16 * 1024;
export const MEMORY_QUERY_MAX = 512;
export const MEMORY_EXCERPT_MAX = 512;
export const MEMORY_LIMIT_DEFAULT = 10;
export const MEMORY_LIMIT_MAX = 50;

export const EXTRACTION_COOLDOWN_MS = 5 * 60 * 1000;
export const EXTRACTION_TIMEOUT_MS = 60 * 1000;
export const EXTRACTION_INPUT_MAX = 64 * 1024;
export const EXTRACTION_MAX_TOKENS = 2048;
export const EXTRACTION_STATUS_SOURCE = 'profile-memory';
export const EXTRACTION_SYSTEM_PROMPT =
  'You maintain long-term memory about how one person likes to work. ' +
  'From the conversation, extract at most one durable fact: a stable preference, convention, or decision the person stated or clearly showed. ' +
  'Ignore task progress, code details, and anything derivable from a repository. Never include secrets. ' +
  'Reply with JSON only: {"title": string, "body": string}. Use an empty body when nothing is worth keeping.';
