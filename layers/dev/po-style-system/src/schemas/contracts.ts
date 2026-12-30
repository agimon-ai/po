import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HEADLESS_HOST_SERVICE } from '@agimon-ai/po-core/headless';
import { defineServiceContract, type PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { PoScaffoldRegistry } from '@agimon-ai/po-scaffold';

import type { RenderArtifactStorage } from '../services/renderImages/type';

/**
 * po-scaffold's host registry (`po/scaffold`), keyed locally by the slice this package writes into.
 * Swap to po-scaffold's `SCAFFOLD_REGISTRY_CONTRACT` once its build exports it.
 */
export const STYLE_SYSTEM_SCAFFOLD_REGISTRY_CONTRACT = defineServiceContract<Pick<PoScaffoldRegistry, 'register'>>()(
  'po/scaffold',
  {
    scope: 'host',
    description: 'Register template sets that the scaffold namespace and the Templates settings pages offer.',
  },
);

/** po-artifact's host storage (`po/artifacts`), read by name for the session-root lookup renders need. */
export const STYLE_SYSTEM_ARTIFACTS_CONTRACT = defineServiceContract<RenderArtifactStorage>()('po/artifacts', {
  scope: 'host',
  description: 'Session artifact folders that style-system renders are copied into.',
});

/**
 * The session agent, read at use time: the preview API also mounts on sessions without one, so the root
 * cannot inject it. Only `context.client` is read.
 */
export const STYLE_SYSTEM_HEADLESS_HOST: PoServiceContract<PoHeadlessHostService> = {
  name: PO_HEADLESS_HOST_SERVICE,
  scope: 'session',
};

/** Only attributed tool writes, never paths inferred from a workspace scan. */
export interface StoryFileChanges {
  readonly sessionId: string;
  subscribe(listener: (paths: readonly string[]) => Promise<void>): () => void;
  flush(): Promise<void>;
}
export const STORY_FILE_CHANGES = defineServiceContract<StoryFileChanges>()('po/file-edit-changes', {
  scope: 'session',
  description: 'Session edits to check for current Story evidence.',
});
