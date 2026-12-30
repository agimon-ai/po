# Multilingual Documentation

English (`README.md` and `docs/`) is the single source of truth for Po documentation.

## Available locales

### Simplified Chinese (`zh-CN`)

- [README.zh-CN.md](../../README.zh-CN.md)
- [Agent Experience](zh-CN/agent-experience.md)
- [Po Guides](zh-CN/guide/README.md) ([Using Po](zh-CN/guide/using-po.md), [Create a personal Po plugin](zh-CN/guide/create-personal-plugin.md))
- [Architecture](zh-CN/architecture.md)
- [Po Framework](zh-CN/framework.md)
- [Po Development](zh-CN/development/README.md) ([Extension architecture](zh-CN/development/extension-architecture.md), [Runtime and scopes](zh-CN/development/runtime-and-scopes.md))
- [Po Brain](zh-CN/brain.md)
- [Platform Matrix](zh-CN/platforms.md)
- [Security](zh-CN/security.md)
- [Self-hosting](zh-CN/self-hosting.md)

### Vietnamese (`vi`)

- [README.vi.md](../../README.vi.md)
- [Agent Experience](vi/agent-experience.md)
- [Po Guides](vi/guide/README.md) ([Using Po](vi/guide/using-po.md), [Create a personal Po plugin](vi/guide/create-personal-plugin.md))
- [Architecture](vi/architecture.md)
- [Po Framework](vi/framework.md)
- [Po Development](vi/development/README.md) ([Extension architecture](vi/development/extension-architecture.md), [Runtime and scopes](vi/development/runtime-and-scopes.md))
- [Po Brain](vi/brain.md)
- [Platform Matrix](vi/platforms.md)
- [Security](vi/security.md)
- [Self-hosting](vi/self-hosting.md)

## Localization guidelines

1. Keep English as the canonical source. Update English docs first, then sync translations.
2. Keep top-level guides and sub-docs under `docs/guide/` and `docs/development/` translated across active locales; generated reference catalogs under `docs/reference/` and proof guides under `docs/proof/` remain English-only unless explicitly localized.
3. Preserve CLI commands, package names, file paths, and honesty guardrails verbatim.
4. Run `pnpm audit:docs` after adding or updating localized files to verify links and formatting rules.
