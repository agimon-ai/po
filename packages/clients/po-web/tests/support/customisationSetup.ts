import { fileURLToPath } from 'node:url';

import { globalSetup } from './bundleSetup';

/** The repository's own example of a person's customisation package, built by the e2e-customisation target. */
const customisationRoot = fileURLToPath(new URL('../../../../../tests/po-template-customisation', import.meta.url));

// Playwright loads the global setup through its default export.
export function customisationSetup(config: unknown): Promise<() => void> {
  return globalSetup(config, [customisationRoot]);
}

export default customisationSetup;
