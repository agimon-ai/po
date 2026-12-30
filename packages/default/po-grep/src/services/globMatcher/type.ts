/** One gitignore style line, compiled. Paths are relative to the directory the rule belongs to and use `/`. */
export interface GlobRule {
  /** The line began with an unescaped `!`. */
  readonly negated: boolean;
  /** The line ended with `/`, so it names directories only. */
  readonly directoryOnly: boolean;
  matches(relativePath: string): boolean;
}
