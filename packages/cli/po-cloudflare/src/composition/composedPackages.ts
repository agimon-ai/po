import { CLOUD_PARITY_LEDGER } from './parityPolicy.ts';

/** Session packages also supply the prompts bundled under /bundle. */
export const COMPOSED_PACKAGES = Object.freeze(
  CLOUD_PARITY_LEDGER.filter((entry) => entry.target === 'server').map((entry) => entry.packageName),
);
export type ComposedPackage = (typeof COMPOSED_PACKAGES)[number];

/** Built by the shell but never installed in a session. */
export const WEB_ONLY_PACKAGES = Object.freeze(
  CLOUD_PARITY_LEDGER.filter((entry) => entry.target === 'web').map((entry) => entry.packageName),
);
