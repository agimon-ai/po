import { PO_COMPOSITION_LOCALES_CONTRACT, PO_LANG_CONTRACT, type PoLangService } from '@agimon-ai/po-core/locale';
import { defineRoot, defineService, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createLangService } from '../../services/langService';

const ROOT_ID = '@agimon-ai/po-lang/host';

/** One `po/lang` per host: language packs register into it and every session translates through it. */
const langRoot = defineRoot(
  Effect.gen(function* () {
    yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // The composition catalogs are optional and read on each lookup, so a later binding is picked up.
    return createLangService(() => scope.resolve(PO_COMPOSITION_LOCALES_CONTRACT)?.() ?? {});
  }),
  {
    id: ROOT_ID,
    exclusive: true,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    services: [
      defineService(
        PO_LANG_CONTRACT,
        Effect.suspend((): Effect.Effect<PoLangService, never, PoRootIdentity<typeof ROOT_ID>> => langRoot.tag),
      ),
    ],
  },
);

export default langRoot;
