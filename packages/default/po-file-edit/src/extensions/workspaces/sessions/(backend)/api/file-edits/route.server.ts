import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { FileEditServerRuntime } from '../../_lib/serverRoot';

/**
 * Mounts this package's HTTP API at `file-edits`, which the folder names.
 *
 * Until this file existed the API was never mounted at all. The session root
 * returns a runtime carrying `api`, but a root's `api` is not folded into the
 * generated entry the way its services and activities are, so the registration
 * was dropped in silence and the cockpit called routes that answered 404.
 *
 * The API reads the files of the host it runs on, so the session runtime builds it
 * from the file system the session was given.
 */
export default defineRoute(
  Effect.map(FileEditServerRuntime, (runtime) => {
    const api = runtime.api[0];
    if (api === undefined) throw new Error('File-edit session runtime has no review API.');
    return api;
  }),
);
