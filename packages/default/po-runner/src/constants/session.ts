export const PO_SESSION_ID_ENV = 'PO_SESSION_ID';

// Copies of po-core's `PO_SESSION_TEMP_DIR` and `SUBAGENT_ROOT_SESSION_ENV`. The per-command runner
// host would otherwise load po-core/platform and po-core/childProcess (about 60 MB RSS) for two strings.
export const PO_SESSION_TEMP_DIR_ENV = 'PO_SESSION_TEMP_DIR';
export const SUBAGENT_ROOT_SESSION_ENV = 'PI_SUBAGENT_ROOT_SESSION';
