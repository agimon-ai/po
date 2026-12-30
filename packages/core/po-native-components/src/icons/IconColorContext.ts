import type { NativeColorToken } from '@agimon-ai/po-theme';
import { type Context, createContext } from 'react';

/**
 * The ink an icon takes when its caller names none. A web icon inherits
 * `currentColor`; a native one cannot, so a Button provides its label colour
 * here and an icon inside it matches the label without being told.
 */
// Annotated: the declaration build otherwise emits `Context<any>` here.
export const IconColorContext: Context<NativeColorToken | undefined> = createContext<NativeColorToken | undefined>(
  undefined,
);
