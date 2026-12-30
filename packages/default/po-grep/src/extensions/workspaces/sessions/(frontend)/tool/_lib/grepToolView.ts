// Imports nothing at runtime: the web and native cards share it, and the native
// bundle may not load the web component library.

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export interface GrepCallView {
  readonly pattern: string;
  /** Search path, glob, case flag, and limit, as the TUI's call heading lists them. */
  readonly details: readonly string[];
}

/** What the grep call heading shows: the pattern, then where and how it searched. */
export function grepCallView(args: Readonly<Record<string, unknown>>, t?: Translate): GrepCallView {
  const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
  return {
    pattern: typeof args.pattern === 'string' ? args.pattern : '',
    details: [
      typeof args.path === 'string' && args.path !== '.' ? args.path : undefined,
      typeof args.glob === 'string' ? args.glob : undefined,
      args.ignoreCase === true ? (t?.('grep.ui.ignoreCase', 'ignore case') ?? 'ignore case') : undefined,
      limit === undefined
        ? undefined
        : (t?.('grep.ui.matches', '{count} matches', { count: limit }) ?? `${limit} matches`),
    ].filter((value): value is string => value !== undefined && value.length > 0),
  };
}
