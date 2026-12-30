import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { VIDEO_EDITOR_PACKAGE } from '../../../constants/videoEditor';
import { VIDEO_SCAFFOLD_REGISTRY_CONTRACT } from '../../../schemas/contracts';

/** Offers the `video-editor` template set to po-scaffold's host registry while both are loaded. */
export const createVideoTemplatesRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const packageResource = yield* PO_PACKAGE_RESOURCE_CONTRACT;
  if (host.scope !== 'host') return undefined;
  // The registry may bind after this package mounts; follow re-registers whenever it appears or changes.
  const stop = scope.follow(VIDEO_SCAFFOLD_REGISTRY_CONTRACT, (registry) => {
    const registration = registry.register(
      {
        id: 'video-editor',
        label: 'Video Editor',
        description: 'HyperFrames compositions ready to open in Studio.',
        readTemplate: (file) => packageResource.read(import.meta.url, `templates/video-editor/${file}`),
      },
      VIDEO_EDITOR_PACKAGE,
    );
    return () => registration.dispose();
  });
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  return undefined;
});
