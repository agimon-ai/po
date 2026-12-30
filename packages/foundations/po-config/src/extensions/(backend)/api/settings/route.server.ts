import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, Path } from 'effect';

import { createSettingsApi } from '../../../../services/settingsApi';
import root from '../../root.server';

/** Standalone child scopes also build enclosing roots. Only the host owns this handler. */
export default defineContribution(
  Effect.gen(function* () {
    const { fs, level } = yield* root.tag;
    if (level !== 'host') return undefined;
    return createSettingsApi(fs, yield* PoInvocation, yield* Path.Path);
  }),
);
