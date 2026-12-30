import { describe, expect, it } from 'vitest';

import {
  NATIVE_HOST_MODULES,
  NATIVE_HOST_MODULE_IDS,
  NATIVE_UNISTYLES_COMPONENTS,
  NATIVE_UNISTYLES_COMPONENT_PREFIX,
} from '../../../src/constants/nativeHost';

describe('native host contract', () => {
  it('pins the only runtime modules a composition may import', () => {
    expect(NATIVE_HOST_MODULES).toEqual([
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
    ]);
    expect(NATIVE_HOST_MODULE_IDS).toEqual([
      ...NATIVE_HOST_MODULES,
      ...NATIVE_UNISTYLES_COMPONENTS.map((name) => `${NATIVE_UNISTYLES_COMPONENT_PREFIX}${name}`),
    ]);
    expect(new Set(NATIVE_HOST_MODULE_IDS).size).toBe(NATIVE_HOST_MODULE_IDS.length);
  });
});
