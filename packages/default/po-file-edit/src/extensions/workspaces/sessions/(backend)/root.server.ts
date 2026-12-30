import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_CRYPTO_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Layer } from 'effect';

import tracking from './_lib/activity';
import { FileEditServerRuntime, createFileEditServerRuntime } from './_lib/serverRoot';

const services = [Layer.effect(FileEditServerRuntime, createFileEditServerRuntime(undefined))] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-file-edit/session',
  exclusive: true,
  inject: [PO_FS_CONTRACT, PO_HOST_CRYPTO_CONTRACT],
  services,
  activities: [tracking],
});
