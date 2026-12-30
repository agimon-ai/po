import { nativeApiTransport } from '@agimon-ai/po-core/native';

import type { SecretRequest } from '../../../../../../types/vaultSecrets';

/** The phone shell's bound transport; it carries the sealed channel and refuses targets outside `/api`. */
export const secretRequest: SecretRequest = (input, init) => nativeApiTransport(input, init);
