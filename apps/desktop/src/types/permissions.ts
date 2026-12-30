/** Asks Desktop for its macOS permission states, or for one permission when `permission` is set. */
export const DESKTOP_PERMISSIONS_IPC_REQUEST = 'po:desktop:permissions';

/** The macOS privacy permissions Po and its agents need, in the order the settings page shows them. */
export const DESKTOP_PERMISSIONS = [
  'accessibility',
  'screen-recording',
  'input-monitoring',
  'microphone',
  'automation',
  'full-disk-access',
] as const;
export type DesktopPermission = (typeof DESKTOP_PERMISSIONS)[number];

/** `per-app` is Automation: macOS asks once for each app Po controls and reports no overall state. */
export type DesktopPermissionState = 'granted' | 'denied' | 'not-determined' | 'per-app';
export type DesktopPermissionStates = Record<DesktopPermission, DesktopPermissionState>;

/** Reads and requests the permissions on the Mac running Desktop. */
export interface DesktopPermissionsAccess {
  read(): DesktopPermissionStates | Promise<DesktopPermissionStates>;
  request(permission: DesktopPermission): Promise<DesktopPermissionStates>;
}

export function isDesktopPermission(value: unknown): value is DesktopPermission {
  return typeof value === 'string' && (DESKTOP_PERMISSIONS as readonly string[]).includes(value);
}
