import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { BROWSE_CONTRACT } from '../../../../../schemas/contracts';

/**
 * This session's browser, as other packages drive it.
 *
 * The session root publishes it as the `po/browse` service. A package that needs it imports `BROWSE_CONTRACT`
 * from `@agimon-ai/po-browse/contract` and names it in `defineRoot(build, { inject: [BROWSE_CONTRACT] })`.
 */
export default defineServiceContract(BROWSE_CONTRACT);
