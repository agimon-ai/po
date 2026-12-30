export * from './dist/packages/cli/po-cloudflare/edgeBuild.mjs';
export { copyShell } from './dist/packages/cli/po-cloudflare/scripts/copyShell.mjs';
export {
  CLOUD_MODES,
  cloudParityInventory,
} from './dist/packages/cli/po-cloudflare/src/composition/parityInventory.mjs';
export { commonDigest } from './commonContentDigest.mjs';
import { edgeInputOptions as edge } from './dist/packages/cli/po-cloudflare/edgeBuild.mjs';
import { checkVersions } from './versions.mjs';
export function edgeInputOptions(composed, localeAssets) {
  return edge(composed, localeAssets, { installedRoots: checkVersions(import.meta.dirname, []) });
}
