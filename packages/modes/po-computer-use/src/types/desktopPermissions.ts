/** The mount's only path: GET reads the permission states, POST asks macOS for one. */
export const DESKTOP_PERMISSIONS_PATH = '/';

/** The macOS privacy permissions Desktop reports, in the order the settings page shows them. */
export const SETTINGS_PERMISSIONS = [
  'accessibility',
  'screen-recording',
  'microphone',
  'automation',
  'full-disk-access',
] as const;
/** Input Monitoring has a dedicated Live Desktop section above the standard rows. */
export const DESKTOP_PERMISSIONS = [...SETTINGS_PERMISSIONS, 'input-monitoring'] as const;
export type DesktopPermission = (typeof DESKTOP_PERMISSIONS)[number];

/** `per-app` is Automation: macOS asks once for each app Po controls and reports no overall state. */
export type DesktopPermissionState = 'granted' | 'denied' | 'not-determined' | 'per-app';
export type DesktopPermissionStates = Record<DesktopPermission, DesktopPermissionState>;

export interface DesktopPermissionRequest {
  readonly permission: DesktopPermission;
}

export function isDesktopPermission(value: unknown): value is DesktopPermission {
  return typeof value === 'string' && (DESKTOP_PERMISSIONS as readonly string[]).includes(value);
}
