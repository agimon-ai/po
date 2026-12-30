export interface IFileEditPaths {
  sessionKey(sessionId: string, env?: Readonly<Record<string, string | undefined>>): string;
  timelinePath(cwd: string, sessionKey: string): Promise<string>;
  /** Where this session's content snapshots live, beside its timeline. */
  snapshotsPath(cwd: string, sessionKey: string): Promise<string>;
  /**
   * The directory every session's state shares. A sweep has to read it, and the
   * paths for one session cannot name it on their own.
   */
  stateDirectory(): string;
}
