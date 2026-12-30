import { fileURLToPath } from 'node:url';

import * as Alchemy from 'alchemy';
import * as Command from 'alchemy/Command';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';

import { resolveTarget } from './deploy.mjs';

export const PoSelfHostCloudflare = Alchemy.Stack(
  'PoSelfHostCloudflare',
  { providers: Command.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const env = {
      CLOUDFLARE_ACCOUNT_ID: yield* Config.String('CLOUDFLARE_ACCOUNT_ID'),
      PO_CF_INSTALL_ID: yield* Config.String('PO_CF_INSTALL_ID'),
      PO_CF_ACTION: yield* Config.String('PO_CF_ACTION'),
      PO_CF_PROVIDER: yield* Config.String('PO_CF_PROVIDER').pipe(Config.withDefault('openrouter')),
      PO_CF_MODEL: yield* Config.String('PO_CF_MODEL'),
    };
    const { worker } = yield* Effect.try(() => resolveTarget(env));
    yield* Command.Exec('PoWorker', {
      command: 'node deploy.mjs --apply',
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      env,
      // Create credentials are read at execution and never put in Alchemy state.
      memo: { include: ['deploy.mjs', 'package-lock.json'] },
      timeout: '15 minutes',
    });
    return { worker };
  }),
);

export default PoSelfHostCloudflare;
