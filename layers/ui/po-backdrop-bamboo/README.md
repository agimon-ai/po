# @agimon-ai/po-backdrop-bamboo

Po's default background: Po the koala under an Australian ghost gum, painted in watercolour and ink, behind whichever web template is in use (Desktop, Elegant or Advanced). `po init` includes `@agimon-ai/po-backdrop-bamboo` in `default.packages`.

It is a `backdrop` host-slot fill, `backdrop-bamboo/bamboo`. Po shows it when `web.backdrop` is unset. Pick another background, or **Plain**, in **Settings > Appearance > Background**. The equivalent configuration is:

```yaml
web:
  backdrop: none # or <pluginId>/<fillId> of an installed backdrop
```

Host choices live in `~/.po/config.yaml`. A repository's `.po/config.yaml` overrides them.

## Behavior

- The surface is the theme's `deep` colour with a neutral grain, so the backdrop keeps the theme's own tone. A dark scheme shows the night painting: Po resting under the moonlit ghost gum.
- The painting is three transparent corner layers sized by the screen's height. At 16:10 they reassemble into the whole painting; wider screens open empty space in the middle, narrower ones shrink the left layers, and a portrait screen keeps the ghost gum and Po.
- At night a few fireflies drift. They hold still under `prefers-reduced-motion`.
- Web only. The phone keeps its own screens.

## Development

```sh
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-backdrop-bamboo --parallel=2
```

The `Backdrops/Bamboo` stories render day and night at 16:10, 21:9, 4:3 and portrait. The layers in `src/extensions/(frontend)/fill/_lib/assets` are cut from the paintings; `INK_ART` in `_lib/inkGeometry.ts` records the cut, and the test checks the files match it.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
