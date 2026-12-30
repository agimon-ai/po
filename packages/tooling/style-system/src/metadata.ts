import packageJson from '../package.json' with { type: 'json' };

export const STYLE_SYSTEM_CLI_NAME = 'po-style-system-tooling';
export const STYLE_SYSTEM_SERVER_NAME = 'style-system';
export const STYLE_SYSTEM_VERSION = packageJson.version;

export type ToolingVersions = Readonly<{
  '@agimon-ai/po-style-system-tooling': string;
  playwright: string;
  vite: string;
}>;

let toolingVersionsPromise: Promise<ToolingVersions> | undefined;

/** Resolve installed tooling package versions lazily so importing the package does not resolve heavy dependencies. */
export function resolveToolingVersions(): Promise<ToolingVersions> {
  if (!toolingVersionsPromise) {
    toolingVersionsPromise = Promise.all([
      import('playwright/package.json', { with: { type: 'json' } }),
      import('vite/package.json', { with: { type: 'json' } }),
    ])
      .then(([playwrightPackage, vitePackage]) =>
        Object.freeze({
          '@agimon-ai/po-style-system-tooling': STYLE_SYSTEM_VERSION,
          playwright: playwrightPackage.default.version,
          vite: vitePackage.default.version,
        }),
      )
      .catch((error: unknown) => {
        toolingVersionsPromise = undefined;
        throw error;
      });
  }
  return toolingVersionsPromise;
}
