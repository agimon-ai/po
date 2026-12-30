// @scaffold-generated
/**
 * Same-process direct event a session root publishes its live-view reader on, so the hub
 * channel, which gets no root context, polls the session's shared runtime.
 */
export const LIVE_VIEW_CLIENT_EVENT = 'po-browse/live-view-client';
/**
 * Same-process direct event the `close` method publishes with the identity ids a person
 * closed, so the hub channel stops showing them as asleep until Po uses them again.
 */
export const DISMISS_IDENTITIES_EVENT = 'po-browse/dismiss-identities';
/** The saved browser profiles, relative to the global `browse` mount. */
export const BROWSE_PROFILES_PATH = '/profiles';
/** The same routes as the cockpit requests them. */
export const BROWSE_PROFILES_ROUTE = `/api/plugins/browse${BROWSE_PROFILES_PATH}`;
/** A remote browser's status (Po Cloud), relative to the `browse` mount. A host without one answers 404. */
export const BROWSE_REMOTE_PATH = '/remote';
/** The same route as the cockpit requests it. */
export const BROWSE_REMOTE_ROUTE = `/api/plugins/browse${BROWSE_REMOTE_PATH}`;
