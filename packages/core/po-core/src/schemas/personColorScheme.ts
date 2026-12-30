import { defineServiceContract } from './serverScope';

export const PO_PERSON_COLOR_SCHEME_SERVICE = 'po/person-color-scheme';

/** The scheme the person sees, already resolved from a theme or the device's system setting. */
export type PersonColorScheme = 'light' | 'dark';

/**
 * The colour scheme of the device the person last wrote from, for one session. Rendering tools default to it
 * when a caller names no theme. A display hint, never authority, and never part of the system prompt.
 */
export interface PoPersonColorScheme {
  read(): PersonColorScheme | undefined;
}

export const PO_PERSON_COLOR_SCHEME_CONTRACT = defineServiceContract<PoPersonColorScheme>()(
  PO_PERSON_COLOR_SCHEME_SERVICE,
  {
    scope: 'session',
    description: "Read the colour scheme of the person's device as a display hint for rendering.",
  },
);

export function isColorScheme(value: unknown): value is PersonColorScheme {
  return value === 'light' || value === 'dark';
}
