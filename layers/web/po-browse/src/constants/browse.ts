/** Service key under which a session's browser is offered to other extensions. */
export const PO_BROWSE_SERVICE = 'po/browse';
/** Host service key of the one manager that owns bound browsers, one per profile directory. */
export const PO_BROWSE_MANAGER_SERVICE = 'po/browse-manager';
/** po-profile's session runtime, read by name so a session without po-profile browses unbound. */
export const PROFILE_RUNTIME_SERVICE = 'po/profile-runtime';
/** Only the grant-aware namespace may address managed Chrome storage. */
export const MANAGED_BROWSER_NAME = /^po-shared-/i;
