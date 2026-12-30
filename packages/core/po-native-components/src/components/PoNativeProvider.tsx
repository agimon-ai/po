import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import type { ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { StyleSheet } from 'react-native-unistyles';

export interface PoNativeProviderProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * The roots every native component needs once: gesture handling and the
 * bottom sheet host. Mount it once at the app root, inside SafeAreaProvider,
 * and around any story that renders a sheet, dialog or menu.
 */
export function PoNativeProvider({ children, style }: PoNativeProviderProps) {
  return (
    <GestureHandlerRootView style={[styles.root, style]}>
      <BottomSheetModalProvider>{children}</BottomSheetModalProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
