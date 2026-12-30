---
name: help-how-to-lang
description: "Add or change Po's translated text: inline English fallbacks, the English catalog, the po/lang service and language packs under layers/lang."
---

# Translate Po

Po's English lives at the call site; language packs translate it by key.

## Writing copy

- Client code: `t('owner.area.id', 'English text')` or `useT()` from `@agimon-ai/po-core/web` (native: `/native`). Keys are dotted, start with the owning package or surface, and never change meaning. Change the key when the English changes meaning.
- Placeholders are `{name}`, filled from the third argument. Never build sentences by concatenating translated pieces.
- Server text (notifications, push, CLI): `scope.resolve(PO_LANG_CONTRACT)?.t(locale, key, english, vars) ?? english` (with `const scope = yield* PO_SERVER_SCOPE_CONTRACT`), `PO_LANG_CONTRACT` from `@agimon-ai/po-core/locale`.
- After adding or changing copy, run `pnpm --filter @agimon-ai/po-lang extract` so `locales/en.json` lists every key. Run `pnpm --filter @agimon-ai/po-lang extract:check` to check the English catalog and package-local translations before publishing.

## Language packs

- Add Vietnamese and Simplified Chinese translations to `locales/vi.json` and `locales/zh-CN.json` in the package that owns the call site. Ship these files through the package's `files` and `exports` fields.
- Language packs under `layers/lang/` declare their tag as `poLocale` and supply language-picker labels. Node and edge servers roll up catalogs from their admitted packages.
- Missing keys fall back to inline English. `extract:check` checks catalog ownership, coverage, and placeholders.
- The person picks a language in Settings; the device locale is the default and English the last fallback.

## Mistakes to avoid

- Use "assistant" (vi "trợ lý", zh-CN "助手") for Po sessions and agents. When `po-assistant-terminology` flags a locale entry, change only the value and keep the key ID.
- Do not translate log lines, error codes, tool names or anything an agent or test parses.
- Do not import `@agimon-ai/po-lang` from `packages/core/*`; the runtime `t` lives in po-core.
- Do not read `process.env` for the locale in runtime code; use `resolveEnvLocale(environment)` with the session's admitted environment.
