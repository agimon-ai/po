/**
 * A Unix socket the owning pi process listens on for the life of a session.
 *
 * Runner supervisors connect to it and watch for the close edge, which arrives
 * on every owner exit path including SIGKILL. That is the one death signal a
 * graceful shutdown handler cannot provide.
 */
export interface ILifeline {
  /** Binds the socket and starts listening. Idempotent; resolves with the path. */
  arm(sessionId: string): Promise<string | undefined>;
  /** Path of the armed lifeline, if arming succeeded. */
  path(): string | undefined;
  /** This runtime's ownership token, retained after dispose for fenced cleanup. */
  forget?(): void | Promise<void>;
  generation?(): string | undefined;
  /** Stops listening and removes the socket. */
  dispose(): Promise<void>;
}

/** One session lifeline the observer process watches, sent to it over IPC. */
export interface LifelineWatch {
  readonly sessionId: string;
  readonly target: string;
  readonly repository: string;
  readonly ownerPid: number;
  /** Unique per arm, so it also names the reply. */
  readonly generation: string;
  /** The session's `.owner` file: the owner removes it once it has cleaned up after itself. */
  readonly marker: string;
  /** The session's own environment: one observer serves sessions that differ in it. */
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/** The observer's reply once it is watching `generation`, or why it cannot. */
export interface LifelineAdmission {
  readonly generation: string;
  readonly error?: string;
}
