/** Mirrors the Mac helper, which never shares the places where macOS keeps and asks for passwords. */
const PROTECTED = new Set(
  [
    'com.apple.SecurityAgent',
    'com.apple.Passwords',
    'com.apple.keychainaccess',
    'com.apple.loginwindow',
    'com.apple.UserNotificationCenter',
  ].map((id) => id.toLowerCase()),
);

/** False for a window the Mac would refuse, so the person is never asked to approve one. Displays pass. */
export function liveShareable(target: Record<string, unknown>): boolean {
  if (typeof target.bundleId !== 'string') return target.windowId === undefined;
  const bundleId = target.bundleId.toLowerCase();
  return bundleId !== '' && !PROTECTED.has(bundleId);
}

/** The Mac adapter's fixed refusal sentences. Other Desktop text can hold private titles, so it is never published. */
const START_REFUSALS = new Set([
  'This Mac does not allow sharing that window.',
  'The window moved, changed or is partly off screen. Put it fully on one screen, then share it again.',
  'The display changed. Choose what to share again.',
  'macOS is not allowing it. Check Accessibility, Screen Recording and Input Monitoring for Po.',
  'macOS could not start the screen capture.',
]);

/** A reason for a failed start that is safe to show everyone in the session and to log. */
export function liveStartFailure(message: string): string {
  return START_REFUSALS.has(message) ? message : 'Po Desktop could not start sharing.';
}
