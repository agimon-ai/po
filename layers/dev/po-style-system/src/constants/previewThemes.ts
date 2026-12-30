/**
 * The shipped Po themes a story preview can render under. Plugin frontends may not
 * import the theme module, so this mirrors BUILTIN_THEMES; tests/previewThemes.test.ts
 * fails when they drift, and the server rejects any name it does not ship.
 */
/** `short` is the segment label where the theme sits beside "Default". */
export const PREVIEW_THEMES: readonly { name: string; label: string; short: string }[] = [
  { name: 'po-one-light', label: 'Po Gumlight (light)', short: 'Light' },
  { name: 'po-nord-dark', label: 'Po Bushnight (dark)', short: 'Dark' },
];
