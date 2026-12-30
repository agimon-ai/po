export const PROFILE_SCRIPT_STORE_SERVICE = 'po/profile-script-store';

/** Under the Po home: permanent `profile-scripts/<profile>/<name>.ts`, pending `<profile>/pending/<session>/<name>.ts`. */
export const PROFILE_SCRIPTS_DIRECTORY = 'profile-scripts';
export const PROFILE_SCRIPT_EXTENSION = '.ts';
export const PROFILE_SCRIPT_PENDING_DIRECTORY = 'pending';
/** Session ids as Po's session stores issue them; anything else is refused as a folder name. */
export const PROFILE_SCRIPT_SESSION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** What `await import('profile/<name>')` names in code mode. */
export const PROFILE_SCRIPT_DOMAIN = 'profile';

/** The same names as skills, so `profile/<name>` is a plain path segment. */
export const PROFILE_SCRIPT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** UTF-8 bytes. */
export const PROFILE_SCRIPT_MAX = 32 * 1024;

/** A saved exec run this session can promote, as `session:exec-<n>`. */
export const PROFILE_SCRIPT_FROM_PATTERN = /^session:(exec-[1-9]\d*)$/;
