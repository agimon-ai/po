import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { PO_INFINITE_CANVAS_CONTRACT } from '../../../../../services/canvasService/type';

/** The session root publishes it once the session has a working directory and file system. */
export default defineServiceContract(PO_INFINITE_CANVAS_CONTRACT);
