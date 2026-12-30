# @agimon-ai/po-lang-zh

Simplified Chinese (zh-CN) language pack for Po. It declares `poLocale: "zh-CN"` in `package.json`, exports its locale tag from `./cli`, adds 简体中文 to the language picker on web and mobile, and enables translations from packages in the active composition.

## Selection

`po init` defines `lang` in `~/.po/presets.yaml` and selects it in `copilot`. For another preset, append `lang` to its existing layers, then run `po sync` and select the preset.

**Verify:** With the pack selected, open the language picker in Settings, choose **简体中文**, and expect supported UI labels to switch to Simplified Chinese.

## Development

Run the package's `build`, `typecheck`, `test`, and `lint` scripts from this directory.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
