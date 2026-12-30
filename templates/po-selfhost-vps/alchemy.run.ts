import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as Alchemy from 'alchemy';
import * as Command from 'alchemy/Command';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';

const projectDir = dirname(fileURLToPath(import.meta.url));

// Optional settings. An unset one is dropped, and scripts/config.mjs supplies the default.
const optional = (name: string) => Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined));

/**
 * One Command.Exec that converges an existing Linux VPS over SSH. Alchemy reruns it when
 * scripts/** or any setting below changes. `alchemy destroy` forgets it but does not
 * undo anything on the VPS: use `npm run uninstall` for that (see README.md).
 */
export default Alchemy.Stack(
  'PoSelfHostVps',
  { providers: Command.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const sshTarget = yield* Config.String('PO_VPS_SSH_TARGET');

    yield* Command.Exec('PoHost', {
      command: 'node scripts/deploy.mjs install',
      cwd: projectDir,
      env: {
        PO_VPS_SSH_TARGET: sshTarget,
        PO_VPS_SSH_PORT: yield* optional('PO_VPS_SSH_PORT'),
        PO_VPS_SSH_CONFIG: yield* optional('PO_VPS_SSH_CONFIG'),
        PO_VPS_PO_VERSION: yield* optional('PO_VPS_PO_VERSION'),
        PO_VPS_PO_WEB_VERSION: yield* optional('PO_VPS_PO_WEB_VERSION'),
        PO_VPS_SERVICE_USER: yield* optional('PO_VPS_SERVICE_USER'),
        PO_VPS_WEB_PORT: yield* optional('PO_VPS_WEB_PORT'),
        PO_VPS_HEADLESS_PORT: yield* optional('PO_VPS_HEADLESS_PORT'),
        PO_VPS_INSTALL_ID: yield* optional('PO_VPS_INSTALL_ID'),
      },
      memo: { include: ['scripts/**'] },
      timeout: '30 minutes',
    });

    return { sshTarget };
  }),
);
