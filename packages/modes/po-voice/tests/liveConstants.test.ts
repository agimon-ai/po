import { PO_VOICE_LIVE_VOICES } from '@agimon-ai/po-config';
import { CODEX_PROVIDER_ID } from '@agimon-ai/po-core/modelGateway';
import { describe, expect, it } from 'vitest';

import { LIVE_SIGN_IN_PROVIDER, LIVE_VOICES } from '../src/constants/voice';

// The web plugin may import only its own constants, so these copies are pinned to their sources.
describe('live constants', () => {
  it('match the config voice list and the unified OpenAI Codex sign-in', () => {
    expect(LIVE_VOICES).toEqual(PO_VOICE_LIVE_VOICES);
    expect(LIVE_SIGN_IN_PROVIDER).toBe(CODEX_PROVIDER_ID);
  });
});
