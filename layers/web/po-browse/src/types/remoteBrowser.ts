/** What a host that runs the browser for its account (Po Cloud) reports to the Browser settings page. */
export interface RemoteBrowserStatus {
  /** False when the host has no browser turned on. */
  readonly enabled: boolean;
  /** Browser seconds the account used today, shared by every session. */
  readonly usedSeconds: number;
  readonly limitSeconds: number;
  /** Browsers open now, and how many the account may hold at once. */
  readonly open: number;
  readonly openLimit: number;
  /** How long a browser stays open after Po last uses it. That time is charged too. */
  readonly idleSeconds: number;
  /** When today's allowance starts again, as an ISO time. */
  readonly resetsAt: string;
}

/** What such a host binds. */
export interface RemoteBrowserStatusService {
  read(): Promise<RemoteBrowserStatus>;
}
