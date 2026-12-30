# @agimon-ai/po-video-editor

HyperFrames Studio preview, timeline inspection, lint, frame stills, and MP4 rendering for Po sessions, integrated with `@agimon-ai/po-author` on local web.

## Activation

`@agimon-ai/po-video-editor` is an opt-in local Node layer. Add a `video-editor` layer with `packages: ['@agimon-ai/po-video-editor']` in your presets file and include it in a preset.

## Host requirements and limits

- Runs on the local Po host where the browser can reach `http://127.0.0.1:<port>` directly. Remote web browsers, Cloudflare Workers, and native phone clients are not supported.
- Pins `hyperframes@0.9.74`. Studio requires an `index.html` file in the composition folder (regular file inside the workspace); read-only operations (`lint`, `GET /context`, `GET /frame`) never create `index.html` automatically.
- Matches `*.hyperframes.html` files case-insensitively. Session videos live in the artifact folder as `videos/<name>/{<name>.hyperframes.html,index.html}`, addressed `artifact:videos/<name>/<name>.hyperframes.html`, and appear in Artifacts > Videos with their renders. Videos tracked in the repository use workspace paths. Raw `.mp4`, `.mov`, and `.webm` files stay on Author's built-in media path.
- Writes output files only inside the composition directory (`stills/`, `theme/`, `renders/`) and refuses symlinked parents or targets.
- The video panel offers Render MP4 (the job runs on the host; a reload restores its status, a host restart loses the status but keeps a finished MP4) and Edit in Studio (opens Studio in its own tab; Author follows the saved HTML).

## Verification

**Verify:** On local web, open a valid `*.hyperframes.html` composition in Author with a regular `index.html` in its folder. Expect the HyperFrames preview to display the composition and respond to playback controls.

```sh
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-video-editor
```
