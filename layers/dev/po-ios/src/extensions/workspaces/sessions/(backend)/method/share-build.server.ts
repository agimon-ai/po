import { defineMethod, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect } from 'effect';

import { iosShareBuildMethod } from '../../../../../schemas/iosUiMethods';
import { invokeIos } from '../../../../../services/iosInvocation';
import iosSessionRoot from '../root.server';

export default defineMethod(
  Effect.map(Effect.all([iosSessionRoot.tag, PoInvocation]), ([root, invocation]) =>
    defineServerMethod(iosShareBuildMethod, ({ buildId }, caller) =>
      invokeIos(
        invocation,
        Effect.gen(function* () {
          const builds = yield* Effect.tryPromise({
            try: root.getBuilds,
            catch: (cause) => new Cause.UnknownError(cause),
          });
          return builds
            ? yield* Effect.tryPromise({
                try: () => builds.share(buildId),
                catch: (cause) => new Cause.UnknownError(cause),
              })
            : {
                ok: false as const,
                reason: 'unavailable' as const,
                message: 'Session build storage is not available.',
              };
        }),
        caller.signal,
      ),
    ),
  ),
);
