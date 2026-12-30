/**
 * The slice of `@babel/core` this plugin calls.
 *
 * Declared here because po-build does not depend on Babel: the extension
 * package supplies it, and no `@types/babel__core` is installed to describe it.
 */
export interface BabelTransformOptions {
  readonly filename: string;
  readonly cwd: string;
  readonly root: string;
  readonly babelrc: false;
  readonly configFile: false;
  readonly sourceMaps: boolean;
  readonly parserOpts: { readonly plugins: readonly string[] };
  readonly plugins: readonly (readonly [unknown, Readonly<Record<string, unknown>>])[];
}

export interface BabelFileResult {
  readonly code?: string | null;
  readonly map?: object | null;
}

export interface BabelCore {
  transformAsync(code: string, options: BabelTransformOptions): Promise<BabelFileResult | null>;
}

/** The rolldown transform result: the rewritten source and its map. */
export interface TransformResult {
  readonly code: string;
  readonly map: object | null;
}

/** The rolldown plugin shape this service returns, without importing rolldown's types. */
export interface UnistylesBabelPlugin {
  readonly name: string;
  transform(code: string, id: string): Promise<TransformResult | undefined>;
}
