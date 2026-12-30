import { createContext, useContext } from 'react';

/**
 * Whether the caller renders inside a bottom sheet. A sheet's text field has
 * to be the bottom sheet's own TextInput, or the keyboard covers it and the
 * sheet never moves; Input reads this instead of asking callers to pick.
 */
export const InsideSheetContext = createContext(false);

export function useInsideSheet(): boolean {
  return useContext(InsideSheetContext);
}
