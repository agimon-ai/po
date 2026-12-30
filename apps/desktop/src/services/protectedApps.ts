/** Same list as controllableBundle in the Mac helper, which guards whole-desktop access. This guards one approved window. */
const PROTECTED = new Set([
  'com.apple.securityagent',
  'com.apple.passwords',
  'com.apple.keychainaccess',
  'com.apple.loginwindow',
  'com.apple.usernotificationcenter',
]);

/** Where macOS keeps and asks for passwords. */
export function protectedApp(bundleId: string): boolean {
  return PROTECTED.has(bundleId.toLowerCase());
}
