# @agimon-ai/po-template-elegant

An independently installable, chat-first web template. Conversations use a centered reading column. Navigation and activity open in accessible drawers, while session controls expand on demand. Plugin panels and settings keep the full available width.

`po init` includes `@agimon-ai/po-template-elegant` in `default.packages`, and `@agimon-ai/po-web` and the phone app bundle it directly. In a custom `~/.po/presets.yaml` or repository `.po/presets.yaml`, keep it in `default.packages` (a repository `default` replaces the personal list rather than merging individual packages) or add it to a layer selected by a preset, then run `po sync`.

Open **Settings > Appearance > Layout**, choose the configuration scope, select **Elegant**, and click **Set as default**. The equivalent configuration is:

```yaml
web:
  template: po-template-elegant
```

Host defaults live in `~/.po/config.yaml`. Workspace defaults live in `.po/config.yaml` and override the host value. Clearing a workspace default restores inheritance.

A template changes presentation, not the active tools, session runtime, or color theme. On the web a template is a complete dashboard application built from the public stores, routes and views of `@agimon-ai/po-web-dashboard`; the host owns the runtime, routes, and saved state. The template renders the rail itself: workspaces, session cards, and the add-workspace dialog (render that dialog at the layout root so it opens while a drawer is closed).

Elegant is the default on the web and the phone: with no `web.template` or `native.template` set, Po Home and the phone app draw it. Advanced stays bundled in both and is one setting away.

In a conversation, adjacent tool calls fold into one activity strip even when history arrives in multiple pages. Visible messages and response boundaries still separate strips. Tap a strip to inspect its calls and failures.

## Package contract

`@agimon-ai/po-build` compiles routed `template/*.web.ts` and `template/*.native.ts` contributions at host, workspace and session scopes. `poWeb` and `poNative` metadata select the generated presentation entries. This package has no Pi or server entry and registers no tools or modes.

- **Web:** `WebTemplateContribution` with `contractVersion: 3` and an `app` component, from `@agimon-ai/po-core/web`. The layout's own props stay private in `_types/layout.ts`.
- **Phone:** `NativeTemplateContribution` with `contractVersion: 2` and both screens, `sessions` and `session`, from `@agimon-ai/po-core/native`. This template draws a quiet session list (chat-list rows under small workspace labels) and the Elegant conversation. The phone app keeps navigation, tabs, pairing and the Activity stack. A phone refuses a v1 phone layout and uses its own bundled templates instead.

## Development

```sh
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-template-elegant --parallel=2
```

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
