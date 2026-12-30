/** One open session that applies a profile. */
export interface ProfileSessionRef {
  readonly sessionId: string;
  readonly workspaceId?: string;
  /** Host-backed assistant check for this session, independent of Calendar availability. */
  readonly isTrustedAssistant?: () => Promise<boolean> | boolean;
}

/** Optional host-backed assistant status reader injected independently of Calendar. */
export interface ProfileTrustedAssistantStatusReader {
  isTrustedAssistant(session: {
    readonly sessionId: string;
    readonly workspaceId?: string;
  }): Promise<boolean> | boolean;
}

/** Which open sessions on this host currently apply each profile. In memory: a restart starts empty. */
export interface ProfileActivity {
  /** Record the profile a session applied; undefined clears it. */
  set(session: ProfileSessionRef, profile: string | undefined): void;
  /** The session closed. */
  remove(sessionId: string): void;
  /** Open sessions applying the profile, in no particular order. */
  sessions(profile: string): readonly ProfileSessionRef[];
}

/**
 * The slice of Calendar's host root (`po/calendar-root`) this package reads, by key. Calendar depends on this
 * package, so the shape is restated here instead of imported.
 */
export interface CalendarRootReader {
  forOwner(owner: { level: 'session'; workspaceId: string; sessionId: string }): {
    // po-assistant-terminology: ignore - restated shape of Calendar's root, owned by po-calendar
    botSession?(session: { sessionId: string; workspaceId: string }): object | undefined;
    ownedSchedule?(): Promise<
      | {
          status: 'ok';
          events: readonly {
            status: string;
            nextDueAt: number | null;
            source?: { packageName: string; externalId: string };
          }[];
        }
      | { status: 'unavailable'; reason: string }
    >;
  };
}

/**
 * The slice of Wake's host root (`po/wake-root`) this package reads, by key. Wake depends on this package, so the
 * shape is restated here instead of imported.
 */
export interface WakeRootReader {
  deadlines(owner: { workspaceId: string; sessionId: string }): Promise<readonly { slot: string; at: number }[]>;
}

/** One open session of a profile as management shows it. */
export interface ProfileSessionStatus {
  readonly sessionId: string;
  readonly workspaceId?: string;
  /** True when the session carries the host-owned assistant marker. */
  // po-assistant-terminology: ignore - wire field of the profile session status response
  readonly bot: boolean;
  /** Epoch ms of the session's next armed Wake deadline; absent when none is booked or Wake is unavailable. */
  readonly nextCheckInAt?: number;
  /** Epoch ms of the session's next other Calendar event, which wakes it on its own. */
  readonly nextEventAt?: number;
}
