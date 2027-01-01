import type { HomeTabsService } from '../homeTabsService/type';

export interface HomeTabsNamespaceOptions {
  /** The session this namespace belongs to; a run from another session is refused. */
  readonly sessionId: string;
  /** Throws once the session or the package is no longer active. */
  readonly assertAvailable: () => void;
  /** Resolved per call, because the database may come and go. */
  readonly service: () => HomeTabsService | undefined;
}
