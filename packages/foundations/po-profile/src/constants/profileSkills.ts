export const PROFILE_SKILL_STORE_SERVICE = 'po/profile-skill-store';

/** Under the Po home: `profile-skills/<profile>/<skill>/SKILL.md`. */
export const PROFILE_SKILLS_DIRECTORY = 'profile-skills';
export const PROFILE_SKILL_FILE = 'SKILL.md';

/** Lowercase letters, digits and hyphens, as skill directories elsewhere in Po. */
export const PROFILE_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PROFILE_SKILL_DESCRIPTION_MAX = 1024;
export const PROFILE_SKILL_BODY_MAX = 32 * 1024;
/** A hand-edited file above this is skipped rather than read into every session. */
export const PROFILE_SKILL_FILE_MAX = 40 * 1024;
/** How long a save or forget waits for the session to apply the change before returning anyway. */
export const PROFILE_SKILL_SETTLE_TIMEOUT_MS = 5000;
export const PROFILE_SKILL_SETTLE_POLL_MS = 10;
