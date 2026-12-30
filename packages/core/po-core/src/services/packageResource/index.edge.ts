import files from 'virtual:po-bundle';

import { createBundlePackageResource, definePackageResource, EMPTY_PACKAGE_RESOURCE } from './shared';

export { createBundlePackageResource, definePackageResource, EMPTY_PACKAGE_RESOURCE };

/** Edge fallback backed by the Worker build's `virtual:po-bundle` map. */
export const defaultPackageResource = createBundlePackageResource(files);
