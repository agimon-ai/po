# @agimon-ai/po-lang

Po's language support. A fixed foundation package: every distribution includes it.

- `po/lang` (host scope): language packs register catalogs; server code calls `t(locale, key, english, vars)`.
- `resolveEnvLocale(environment)`: the locale a process environment asks for (`PO_LANG`, `LC_ALL`, `LC_MESSAGES`, `LANG`).
- `locales/en.json`: every key used with `t('key', 'English')` under `packages/` and `layers/`, refreshed by `pnpm extract` and checked by `pnpm extract:check`.

Language packs live under `layers/lang/*`, such as `@agimon-ai/po-lang-zh` (Simplified Chinese) and `@agimon-ai/po-lang-vi` (Vietnamese).

For additional locales, check the seeded `lang` layer in your preset configuration and select it
in the preset you use.

## Development

Run the package's `build`, `typecheck`, `test`, and `lint` scripts from this directory.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
