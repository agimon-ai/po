import { defineOnboarding, t } from '@agimon-ai/po-core/web';

import { CODEX_PROVIDER } from '../../../constants/imagegen';
import { ImageMakerSetup } from './_components/ImageMakerSetup';

/** Image maker works once the "OpenAI Codex" sign-in exists; it may be on before that. */
export default defineOnboarding({
  id: 'image-maker',
  activation: 'before-setup',
  status: async ({ isSignedIn }) =>
    (await isSignedIn(CODEX_PROVIDER))
      ? { state: 'ready', detail: t('imageGen.setup.ready', 'Signed in to OpenAI Codex.') }
      : { state: 'needs-setup', detail: t('imageGen.setup.needed', 'Sign in to OpenAI Codex.') },
  component: ImageMakerSetup,
});
