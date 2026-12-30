import { defineRoute } from '@agimon-ai/po-core/pluginAbi';

import { desktopPermissionsApi } from '../../../../services/desktopPermissionsApi';

/** Mounts Desktop's macOS permissions at `desktop-permissions`, which the folder names. */
export default defineRoute(desktopPermissionsApi);
