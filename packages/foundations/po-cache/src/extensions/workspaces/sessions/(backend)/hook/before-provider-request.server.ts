import { defineHook } from '@agimon-ai/po-core/pluginAbi';

import { cacheHooks } from '../_lib/cacheHooks';
export default defineHook({
  ...cacheHooks.find((hook) => hook.event === 'before_provider_request')!,
  name: 'cache-rewrite-provider-key',
  description: 'Rewrite the provider prompt cache key using the session namespace and model fingerprint.',
});
