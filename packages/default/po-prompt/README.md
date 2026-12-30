# @agimon-ai/po-prompt

Saved prompt templates and staged recent prompts for Po.

Select `@agimon-ai/po-prompt` in `.po/presets.yaml`. It requires Node.js 24 or newer; optional Pi peer compatibility is declared in [package.json](package.json).

## Use

Open **Prompt template** on web, **Prompts** on native, or send `/prompts` to open saved prompts. Choosing one sends it to the focused session. The picker also creates, edits, and removes templates, with confirmation before replacement or removal. A user message's **Save as prompt** action opens the editor with that message's text.

Saved templates live under the host-admitted agent directory's `prompts` folder. They are not conversation history. Recent staged prompts remain in the session's memory and are not exposed by the saved-template API.

## API and storage

The routed API declares the `prompts` mount. Use the generated API client to select host, workspace, or session scope instead of constructing URLs by hand. These paths are relative to that mount:

| Method | Path             | Purpose                                                           |
| ------ | ---------------- | ----------------------------------------------------------------- |
| GET    | `/prompts`       | List saved templates by name                                      |
| PUT    | `/prompts/:name` | Create or replace a template with a JSON `{ "text": "..." }` body |
| DELETE | `/prompts/:name` | Remove a template                                                 |

Names must satisfy the store's name rules. Writes reject empty text and content above 65,536 UTF-8 bytes. Filesystem failures are reported, not treated as an empty library. On Node, saves write a private temporary file before renaming it into place.

## Help and integration

In Help mode, load the package's [help-how-to-prompt](src/prompts/help-how-to-prompt/SKILL.md) guide. The root exports `createNodeSavedPromptStore` (given an admitted filesystem, environment and home directory) and `createRecentPrompts` for hosts that need the underlying stores.

## Development

Run this package's `build`, `typecheck`, `test`, and `lint` scripts from its directory.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
