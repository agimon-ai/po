import fs from 'node:fs/promises';

import { desktopCapturer, shell, systemPreferences } from 'electron';

import type { DesktopPermission, DesktopPermissionState, DesktopPermissionStates } from '../../types/permissions';
import { hasInputMonitoring } from './computerUseBackend';
const PRIVACY_PANE: Record<DesktopPermission, string> = {
  'input-monitoring': 'Privacy_ListenEvent',
  accessibility: 'Privacy_Accessibility',
  'screen-recording': 'Privacy_ScreenCapture',
  microphone: 'Privacy_Microphone',
  automation: 'Privacy_Automation',
  'full-disk-access': 'Privacy_AllFiles',
};

/** Readable only with Full Disk Access; macOS has no API that reports the grant itself. */
const FULL_DISK_ACCESS_PROBE = '/Library/Application Support/com.apple.TCC/TCC.db';

function mediaState(kind: 'microphone' | 'screen'): DesktopPermissionState {
  const status = systemPreferences.getMediaAccessStatus(kind);
  if (status === 'granted' || status === 'not-determined') return status;
  return 'denied';
}

async function hasFullDiskAccess(): Promise<boolean> {
  try {
    await fs.access(FULL_DISK_ACCESS_PROBE, fs.constants.R_OK);
    return true;
  } catch {
    // EPERM is the documented signal that the grant is missing.
    return false;
  }
}

/** Reads every permission without prompting. */
export async function desktopPermissionStates(): Promise<DesktopPermissionStates> {
  return {
    'input-monitoring': (await hasInputMonitoring()) ? 'granted' : 'denied',
    accessibility: systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied',
    'screen-recording': mediaState('screen'),
    microphone: mediaState('microphone'),
    automation: 'per-app',
    'full-disk-access': (await hasFullDiskAccess()) ? 'granted' : 'denied',
  };
}

/**
 * Asks macOS for one permission on this Mac: the system prompt where macOS still offers
 * one, otherwise the matching System Settings pane, since a refusal can only be undone there.
 */
export async function requestDesktopPermission(permission: DesktopPermission): Promise<DesktopPermissionStates> {
  if (permission === 'microphone' && mediaState('microphone') === 'not-determined') {
    await systemPreferences.askForMediaAccess('microphone');
  } else if (permission === 'screen-recording' && mediaState('screen') === 'not-determined') {
    // Listing screens is what makes macOS show its Screen Recording prompt.
    await desktopCapturer.getSources({ types: ['screen'] });
  } else {
    // Adds Po to the Accessibility list, so the pane opened below already names it.
    if (permission === 'accessibility') systemPreferences.isTrustedAccessibilityClient(true);
    await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${PRIVACY_PANE[permission]}`);
  }
  return desktopPermissionStates();
}
