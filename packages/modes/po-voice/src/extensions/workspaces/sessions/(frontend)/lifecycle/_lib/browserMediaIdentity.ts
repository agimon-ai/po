import { poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { clientMetadata } from '@agimon-ai/po-web-security/browser';

/** Voice uses the shell identity, never a second voice-only identity. */
export function browserVoiceMediaClientId(): string {
  const result = poClientMetadataFrom({ header: clientMetadata() });
  if (result.status !== 'ok' || !result.metadata.instanceId)
    throw new Error('Voice requires the shell client instance identity.');
  return result.metadata.instanceId;
}
