import {
  PO_HOST_REQUESTS_CONTRACT,
  PO_MODEL_SETTINGS_CONTRACT,
  PO_SHARED_MODELS_CONTRACT,
} from '@agimon-ai/po-core/modelGateway';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';

import { createGatewayRoot } from '../../services/gatewayRoot';

export default defineRoot(createGatewayRoot, {
  id: '@agimon-ai/po-gateway/host',
  exclusive: false,
  inject: [
    PO_HOST_REQUESTS_CONTRACT,
    PO_SHARED_MODELS_CONTRACT,
    PO_MODEL_SETTINGS_CONTRACT,
    PO_PI_EXTENSION_SUPPORT_CONTRACT,
  ],
});
