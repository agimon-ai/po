# Customising a template from your own package

This private package shows how to customise **whichever template Po uses** (Elegant, Advanced, or another one) without writing a template yourself. Po's end-to-end test builds it and checks the customisations in Elegant and Advanced.

Follow the [workspace requirements](../../CONTRIBUTING.md#requirements) first. From the repository root, install Playwright Chromium using the web client's Playwright version, then run the Nx target:

```bash
pnpm --dir packages/clients/po-web exec playwright install chromium
pnpm nx run @agimon-ai/po-web:e2e-customisation
```

The target builds the fixture before running the Chromium suite. Browser behavior is not verified live here.

| File                                        | What it does                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fill/Backdrop.backdrop.web.tsx`, `.native` | Paints a futuristic night on a canvas behind the whole app: drifting auroras, a glowing particle network and a neon grid. Po makes the panels translucent while it is mounted. |
| `fill/ComposerFrame.composer-region.*`      | Sweeps a neon scan line above the composer. The default composer arrives as `children`, so this decorates it.                                                                  |
| `fill/Welcome.empty-state-region.web.tsx`   | Replaces the empty conversation. A fill that leaves out `children` replaces the default.                                                                                       |
| `fill/Boom.composer-region.web.tsx`         | Throws while `localStorage['po.test.boom']` is set. Po falls back to what it wrapped, so a broken override never takes the composer down.                                      |
| `theme/midnight.web.ts`, `.native`          | Adds `Midnight (dark)` under Appearance > From your plugins, as `<pluginId>-midnight`. All its colors are hex, so it works on the phone too.                                   |
| `fill/customisation.css`                    | Your own CSS, targeting `data-po-region` hooks. Unlayered rules beat everything; rules in `@layer po-user` beat the template's Tailwind utilities.                             |

## Rules of thumb

- Target `[data-po-region='rail' | 'header' | 'content' | 'composer' | 'controls' | 'activity' | 'settings']`, never a template's class names. Class names change between versions; the region hooks are a contract.
- Backdrops, ambient fills and themes are host-scoped, so put them at the root `src/extensions/(frontend)/`. That way switching sessions never restarts them.
- A detailed backdrop can lighten the panels with `--po-backdrop-wash` and `--po-backdrop-blur` on `:root`, as `customisation.css` does.
- Several fills on one region nest in plugin order. Each fill gets the inner result as `children`.
