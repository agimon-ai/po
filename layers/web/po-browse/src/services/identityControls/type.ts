/** What a person can do to a whole profile browser from the Browser tab. */
export interface IdentityControls {
  /** Releases this session's tabs. The last release saves the profile and closes the browser. */
  sleep(profileName: string, signal: AbortSignal): Promise<void>;
  /**
   * Opens the profile's browser in the given window mode with its tabs. A live browser is put to
   * sleep first and reopens the tabs it held; an asleep one reopens `urls`.
   */
  relaunch(profileName: string, headless: boolean, urls: readonly string[], signal: AbortSignal): Promise<void>;
}
