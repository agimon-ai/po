export const SOCKET_NAME = 'lifeline.sock';
export const SOCKET_PATH_LIMIT = 100;
export const SOCKET_HASH_LENGTH = 12;
export const SOCKET_MODE = 0o600;
/** Starts runnerHost as the observer that cleans up after every session of one owner. */
export const OBSERVE_SESSIONS_FLAG = '--observe-sessions';
/** How long the observer has to start, and then to confirm each lifeline it watches. */
export const OBSERVER_TIMEOUT_MS = 5_000;
