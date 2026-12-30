const path = require('node:path');

const { getDefaultConfig } = require('expo/metro-config');

module.exports = function createMetroConfig(projectRoot) {
  const config = getDefaultConfig(projectRoot);

  // RN 0.87 removed rn-get-polyfills, which Expo 57 still requests.
  const getPolyfills = require(
    require.resolve('@react-native/js-polyfills', {
      paths: [path.dirname(require.resolve('react-native/package.json'))],
    }),
  );
  config.serializer.getPolyfills = ({ platform }) => (platform ? getPolyfills() : []);

  /**
   * Workspace packages (po-web-components, extension layers) must share po-native's single copy of these
   * runtime modules. Resolving them as if imported from po-native keeps platform fields and exports
   * conditions intact while pinning the copy.
   */
  const PINNED = new Set([
    'react',
    'react-native',
    'react-native-unistyles',
    'react-native-reanimated',
    'react-native-worklets',
    'react-native-gesture-handler',
    'react-native-safe-area-context',
    'react-native-screens',
    '@shopify/flash-list',
    '@gorhom/bottom-sheet',
    'expo-haptics',
    'expo-symbols',
    'expo-clipboard',
    'expo-font',
    '@expo/vector-icons',
    '@react-native-segmented-control/segmented-control',
    // po-identity's phone account runs inside the app: one auth client and store copy, with the app's Expo modules.
    'better-auth',
    '@better-auth/expo',
    '@tanstack/store',
  ]);
  const anchor = path.join(__dirname, 'package.json');
  const upstream = config.resolver.resolveRequest;

  config.resolver.resolveRequest = (context, moduleName, platform) => {
    const resolve = upstream ?? context.resolveRequest;
    if ([...PINNED].some((name) => moduleName === name || moduleName.startsWith(`${name}/`)))
      return resolve({ ...context, originModulePath: anchor }, moduleName, platform);
    return resolve(context, moduleName, platform);
  };

  return config;
};
