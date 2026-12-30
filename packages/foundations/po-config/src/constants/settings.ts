export const KEY_SEPARATOR = '.';

/** The repeatable query parameter naming which keys a read is about. */
export const KEY_QUERY_PARAM = 'key';

/** The repeatable JSON-array query parameter for key paths whose segments may contain dots. */
export const KEY_PATH_QUERY_PARAM = 'keyPath';

export const SELECTION_KEYS = {
  preset: ['selection', 'preset'],
  domains: ['selection', 'domains'],
  profile: ['selection', 'profile'],
} as const;
