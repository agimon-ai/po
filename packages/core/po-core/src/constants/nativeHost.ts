/**
 * The only modules a native composition may import at runtime.
 *
 * Defined once here. The CLI native build marks exactly these as external and
 * fails on any other bare import, and the po-native shell builds a frozen module
 * map whose keys must equal this list plus the Unistyles component paths.
 */

/**
 * Semantic version of the native host API exposed to signed plugin bundles.
 * Independent of Expo marketing version, CFBundleVersion, and bundle signer revision.
 *
 * - Patch (x.y.Z): backwards-compatible fixes with no plugin-visible contract change.
 * - Minor (x.Y.0): additive Swift/native host module capabilities or optional parameters.
 * - Major (X.0.0): removals, signature changes, or incompatible plugin-visible behavior.
 */
export const NATIVE_HOST_API_VERSION = '1.3.0';

/** Bare specifiers the shell provides to every native composition. */
export const NATIVE_HOST_MODULES = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-native',
  'react-native-unistyles',
  '@tanstack/store',
  'effect',
  '@agimon-ai/po-core/native',
  '@agimon-ai/po-native-components',
  '@agimon-ai/po-native-components/shell',
  '@agimon-ai/po-native-dashboard',
  '@gorhom/bottom-sheet',
  'expo-symbols',
  'expo-haptics',
  'expo-clipboard',
  '@expo/vector-icons/MaterialIcons',
  '@shopify/flash-list',
  '@react-native-segmented-control/segmented-control',
  'react-native-safe-area-context',
] as const;

/** Prefix of the component imports the Unistyles Babel plugin generates. */
export const NATIVE_UNISTYLES_COMPONENT_PREFIX = 'react-native-unistyles/components/native/';

/**
 * Every component under `components/native/` in react-native-unistyles 3.5.2. The Babel plugin can emit
 * all of them, including `NativeText` and `NativeView` for the `unstable_Native*` aliases.
 */
export const NATIVE_UNISTYLES_COMPONENTS = [
  'ActivityIndicator',
  'Animated',
  'FlatList',
  'Image',
  'ImageBackground',
  'KeyboardAvoidingView',
  'NativeText',
  'NativeView',
  'Pressable',
  'RefreshControl',
  'SafeAreaView',
  'ScrollView',
  'SectionList',
  'Switch',
  'Text',
  'TextInput',
  'TouchableHighlight',
  'TouchableOpacity',
  'View',
  'VirtualizedList',
] as const;

/** The complete host module list: the bare modules plus one specifier per Unistyles component. */
export const NATIVE_HOST_MODULE_IDS: readonly string[] = [
  ...NATIVE_HOST_MODULES,
  ...NATIVE_UNISTYLES_COMPONENTS.map((name) => `${NATIVE_UNISTYLES_COMPONENT_PREFIX}${name}`),
];
