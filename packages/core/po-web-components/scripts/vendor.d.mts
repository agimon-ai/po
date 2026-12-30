/** Points the vendored packages at dist/vendor instead of bundling or importing them. */
export function vendoredPackages(extension: '.mjs' | '.cjs'): {
  name: string;
  resolveId: { order: 'pre'; handler(id: string): { id: string; external: true } | undefined };
};

/** Fills dist/vendor. Runs after the package build, which cleans dist. */
export function writeVendoredPackages(): Promise<void>;
