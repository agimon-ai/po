# po-theme

Po palette and theme tokens with no framework or runtime dependencies, shared by web, native and server-rendered pages.

- `@agimon-ai/po-theme`: theme types, parsing, derivation, CSS variables (`themeCssVariables`), the native palette (`nativeTheme`) and the Pi theme bridge.
- `@agimon-ai/po-theme/themes/*.json`: the shipped Po Bloom light (`po-one-light`) and Po Nord dark (`po-nord-dark`) themes.

`@agimon-ai/po-web-components` copies the shipped JSON themes under `./themes/*.json`. Change a colour here and in `po-web-components/styles/theme.css` together; the contrast and copy tests in `po-web-components/tests/theme` guard the pairing.

## Verify

Run `pnpm --filter @agimon-ai/po-web-components test` from the checkout. Expect the theme
tests to accept the shipped palette and reject an unknown built-in name.
