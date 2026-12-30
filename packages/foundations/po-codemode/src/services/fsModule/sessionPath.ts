export interface PathModuleLike {
  readonly resolve: (...paths: string[]) => string;
  readonly relative: (from: string, to: string) => string;
  readonly join: (...paths: string[]) => string;
  readonly dirname: (path: string) => string;
  readonly basename: (path: string, suffix?: string) => string;
  readonly extname: (path: string) => string;
  readonly normalize: (path: string) => string;
  readonly isAbsolute: (path: string) => boolean;
  readonly sep: string;
  readonly delimiter: string;
  readonly posix?: PathModuleLike;
  readonly win32?: PathModuleLike;
  readonly [key: string]: unknown;
}

/**
 * Wrap a path module so `resolve` and `relative` anchor relative inputs to the session's `cwd`
 * instead of the server process's `process.cwd()`.
 */
export function createSessionPath<T extends PathModuleLike>(basePath: T, cwd: string): T {
  const resolve = (...segments: string[]) => basePath.resolve(cwd, ...segments);
  const relative = (from: string, to: string) => basePath.relative(resolve(from), resolve(to));
  const wrapped: Record<string, unknown> = {
    ...basePath,
    resolve,
    relative,
  };
  if (basePath.posix !== undefined) {
    wrapped.posix =
      basePath.posix === basePath
        ? wrapped
        : {
            ...basePath.posix,
            resolve: (...segments: string[]) => basePath.posix!.resolve(cwd, ...segments),
            relative: (from: string, to: string) =>
              basePath.posix!.relative(basePath.posix!.resolve(cwd, from), basePath.posix!.resolve(cwd, to)),
          };
  }
  return wrapped as T;
}
