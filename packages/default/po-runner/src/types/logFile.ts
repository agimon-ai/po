/** An open append handle for one runner's log. */
export interface LogWriter {
  readonly path: string;
  readonly generation?: string;
  append(text: string): Promise<void>;
  /** Bytes currently in the file at `path`; rotation restarts the count. */
  size(): number;
  close(): Promise<void>;
}

/** Opens runner log files, truncating any output left by a previous runner of the same name. */
export interface ILogFile {
  open(id: string): Promise<LogWriter>;
}
