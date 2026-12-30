import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createPiExtensionSupport } from '@agimon-ai/po-pi-extension';

export function createTestPiExtensionSupport() {
  const platform = createNodePlatform();
  return createPiExtensionSupport(platform.path, platform.asyncContext);
}
