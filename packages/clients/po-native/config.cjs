const { DEFAULT_CLOUD_ORIGIN } = require('@agimon-ai/po-core/cloudOrigin');
const { withPodfileProperties, withXcodeProject } = require('expo/config-plugins');

/** TailcatKit's minimum, so the app, its extensions and every pod build for it. */
const IOS_DEPLOYMENT_TARGET = '17.0';
const withIosDeploymentTarget = (input) =>
  withXcodeProject(
    withPodfileProperties(input, (mod) => {
      mod.modResults['ios.deploymentTarget'] = IOS_DEPLOYMENT_TARGET;
      return mod;
    }),
    (mod) => {
      for (const entry of Object.values(mod.modResults.pbxXCBuildConfigurationSection())) {
        const settings = entry.buildSettings;
        if (settings?.IPHONEOS_DEPLOYMENT_TARGET) settings.IPHONEOS_DEPLOYMENT_TARGET = IOS_DEPLOYMENT_TARGET;
      }
      return mod;
    },
  );

function createNativeConfig(options = {}) {
  const bundleIdentifier = options.bundleIdentifier ?? 'ai.po.app';
  const apnsEnvironment = options.apnsEnvironment ?? process.env.PO_NATIVE_APNS_ENVIRONMENT ?? 'development';
  if (apnsEnvironment !== 'development' && apnsEnvironment !== 'production') {
    throw new Error('PO_NATIVE_APNS_ENVIRONMENT must be development or production.');
  }

  const iosBuildNumber = process.env.PO_NATIVE_IOS_BUILD_NUMBER?.trim();
  if (iosBuildNumber !== undefined && !/^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/u.test(iosBuildNumber)) {
    throw new Error('PO_NATIVE_IOS_BUILD_NUMBER must be a valid CFBundleVersion (for example 42).');
  }
  // A production build must name its identity home explicitly; the default issuer is for development only.
  const issuer =
    options.identityIssuer ?? (process.env.PO_NATIVE_IDENTITY_ISSUER?.trim() || options.defaultIdentityIssuer);
  if (apnsEnvironment === 'production' && !issuer?.trim()) {
    throw new Error('PO_NATIVE_IDENTITY_ISSUER must be set when PO_NATIVE_APNS_ENVIRONMENT is production.');
  }
  const identityIssuer = URL.parse(issuer ?? DEFAULT_CLOUD_ORIGIN);
  if (
    !identityIssuer ||
    identityIssuer.protocol !== 'https:' ||
    identityIssuer.username ||
    identityIssuer.password ||
    identityIssuer.pathname !== '/' ||
    identityIssuer.search ||
    identityIssuer.hash
  ) {
    throw new Error('PO_NATIVE_IDENTITY_ISSUER must be an HTTPS origin.');
  }
  const config = {
    name: options.name ?? 'Po',
    slug: 'po',
    scheme: options.scheme ?? 'po',
    extra: {
      identityIssuer: identityIssuer.origin,
      disableSurfaceFreeze: process.env.PO_DISABLE_SURFACE_FREEZE === '1',
      disableStagedPlugins: process.env.PO_DISABLE_STAGED_PLUGINS === '1',
    },
    version: '0.0.1',
    icon: require.resolve('./assets/icon.png'),
    orientation: 'portrait',
    platforms: ['ios', 'android'],
    ios: {
      bundleIdentifier,
      usesAppleSignIn: true,
      infoPlist: { NSLocalNetworkUsageDescription: 'Connect to your paired Po computer on your local network.' },
      // Pinned here: expo-widgets otherwise writes 'development' first and expo-notifications keeps it.
      entitlements: { 'aps-environment': apnsEnvironment },
      // Export compliance answer on App Store Connect: no non-exempt encryption.
      config: { usesNonExemptEncryption: false },
      ...(iosBuildNumber ? { buildNumber: iosBuildNumber } : {}),
      ...(process.env.APPLE_TEAM_ID ? { appleTeamId: process.env.APPLE_TEAM_ID } : {}),
    },
    android: {
      package: options.androidPackage ?? 'ai.agimon.po',
      ...(process.env.PO_NATIVE_ANDROID_GOOGLE_SERVICES_FILE
        ? { googleServicesFile: process.env.PO_NATIVE_ANDROID_GOOGLE_SERVICES_FILE }
        : {}),
      blockedPermissions: ['android.permission.READ_EXTERNAL_STORAGE', 'android.permission.WRITE_EXTERNAL_STORAGE'],
    },
    plugins: [
      'expo-apple-authentication',
      ['expo-notifications', { mode: apnsEnvironment, defaultChannel: 'po-notifications' }],
      ['expo-secure-store', { faceIDPermission: 'Confirm it is you before Po does something important.' }],
      ['expo-camera', { cameraPermission: 'Scan a Po pairing QR code.' }],
      [
        'expo-image-picker',
        {
          photosPermission: 'Attach photos to your message for Po.',
          cameraPermission: false,
        },
      ],
      [
        'react-native-audio-api',
        {
          iosMicrophonePermission: 'Record your voice for Po while you choose to record.',
          iosBackgroundMode: true,
          androidPermissions: [
            'android.permission.RECORD_AUDIO',
            'android.permission.FOREGROUND_SERVICE',
            'android.permission.FOREGROUND_SERVICE_MICROPHONE',
            'android.permission.POST_NOTIFICATIONS',
          ],
          androidForegroundService: true,
          androidFSTypes: ['microphone'],
          disableFFmpeg: true,
        },
      ],
      '@config-plugins/react-native-webrtc',
      // Xcode mods run in reverse registration order. Generate the extension before signing it.
      [
        '@agimon-ai/po-expo-signing',
        {
          PO_NATIVE_IOS_PROFILE: process.env.PO_NATIVE_IOS_PROFILE,
          PO_NATIVE_IOS_WIDGET_PROFILE: process.env.PO_NATIVE_IOS_WIDGET_PROFILE,
          PO_NATIVE_IOS_CODE_SIGN_IDENTITY: process.env.PO_NATIVE_IOS_CODE_SIGN_IDENTITY,
        },
      ],
      [
        'expo-widgets',
        {
          bundleIdentifier: bundleIdentifier + '.ExpoWidgetsTarget',
          groupIdentifier: options.appGroup ?? 'group.' + bundleIdentifier,
          enablePushNotifications: true,
        },
      ],
    ],
  };

  // Registered before the listed plugins, so its Xcode mod runs last and also covers the widget extension.
  return withIosDeploymentTarget(config);
}
module.exports = { createNativeConfig };
