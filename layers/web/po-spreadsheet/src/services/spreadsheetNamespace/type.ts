export interface SpreadsheetNamespaceOptions {
  /** The session this namespace belongs to; a run from another session is refused. */
  readonly sessionId: string;
  /** Throws once the session or the package is no longer active. */
  readonly assertAvailable: () => void;
  /** The session's spreadsheet API, the one the canvas uses, so both share workbooks and save rules. */
  readonly request: (path: string, init?: RequestInit) => Response | Promise<Response>;
}
