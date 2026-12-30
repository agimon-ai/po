import { defineNativePlugin } from '@agimon-ai/po-core/native';

/**
 * The phone ships this plugin inside the app (po-native `bundledPlugins`), so its account and
 * first-run fills exist before any computer is paired and never come from a host download.
 */
export const nativePlugin = defineNativePlugin({
  id: 'identity',
  packageName: '@agimon-ai/po-identity',
  host: {
    // ponytail: passes the phone's own first-run setup through until the account screens move here.
    fills: [{ slot: 'onboarding-region', id: 'account', component: ({ children }) => children }],
  },
});

export default nativePlugin;
