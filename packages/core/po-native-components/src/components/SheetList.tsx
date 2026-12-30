import { BottomSheetFlatList } from '@gorhom/bottom-sheet';
import { useContext } from 'react';
import type { FlatListProps } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { withUnistyles } from 'react-native-unistyles';

import { SheetContext } from './Sheet';
import { SheetFrame } from './SheetFrame';

export interface SheetListProps<T> extends FlatListProps<T> {
  /** Use inside a persistent SheetContent with scrollable={false}. */
  embedded?: boolean;
  /** Reset the list without replacing its modal owner. */
  listKey?: string;
  /** The sheet holds unsaved work: a prompt arriving in the conversation leaves it open with a note. */
  keep?: boolean;
}

// Gorhom normalizes scroll styles internally; resolve Unistyles before that boundary.
const ThemedSheetFlatList = withUnistyles(BottomSheetFlatList) as typeof BottomSheetFlatList;
/** A sheet's only vertical scroll owner. Put headings and controls in its header/footer. */
export function SheetList<T>({ contentContainerStyle, embedded = false, listKey, keep, ...props }: SheetListProps<T>) {
  const state = useContext(SheetContext);
  const insets = useContext(SafeAreaInsetsContext);
  const list = (
    <SheetContext.Provider value={state}>
      <ThemedSheetFlatList<T>
        key={listKey}
        keyboardShouldPersistTaps="handled"
        {...props}
        contentContainerStyle={[{ paddingBottom: insets?.bottom ?? 0 }, contentContainerStyle]}
      />
    </SheetContext.Provider>
  );
  return embedded ? (
    list
  ) : (
    <SheetFrame open={state.open} onClose={() => state.setOpen(false)} scrollable={false} keep={keep}>
      {list}
    </SheetFrame>
  );
}
