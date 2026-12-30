import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineServerCommand, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_RUNTIME_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createPresetServerCommand } from '../_lib/presetServerCommand';
import presetRoot from '../root.server';

export default defineServerCommand(
  Effect.gen(function* () {
    const agent = yield* presetRoot.tag;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    const invocation = yield* PoInvocation;
    const hostRuntime = yield* PO_HOST_RUNTIME_CONTRACT;
    if (hostRuntime.homeDirectory === undefined) {
      return yield* Effect.die(new Error(`Host runtime "${hostRuntime.kind}" binds no home directory`));
    }
    return createPresetServerCommand(
      yield* Path.Path,
      agent,
      fs,
      invocation,
      hostRuntime.homeDirectory,
      (key, fallback, vars) =>
        scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
        formatMessage(fallback, vars),
    );
  }),
);
