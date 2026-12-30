# @agimon-ai/po-image-gen

Generate and edit images using the ChatGPT subscription sign-in that Po features share (Image generation, Web search, Voice). Credentials stay inside the Po host. No API-key fallback or automatic retries.

## Activation

`po init` defines the `image-gen` layer in `~/.po/presets.yaml` and selects it in `copilot`. To use it in another preset, append `image-gen` to its existing `layers`; do not register the package again.

Sign in to **OpenAI Codex** under Settings > Providers. Image entitlement and quota depend on your account. This uses the same private ChatGPT image endpoints as Codex, which may change without notice.

## Tool

`imagegen` accepts:

- `prompt`: non-blank image instructions.
- `transparent_background`: optional boolean.
- `referenced_image_paths`: optional list of up to five absolute local PNG, JPEG, WebP, or GIF file paths. Omit for a new image; supply for an edit. A GIF is sent as a PNG of its first frame. Each file is limited to 20 MiB, with 50 MiB total.
- `num_last_images_to_include`: optional 1 to 5. Edits the most recent images from user messages and tool results instead, for targets without a local path. Never combined with `referenced_image_paths`; fails when fewer images are available. Same size limits.

These match Codex's `image_gen.imagegen` arguments. Codex fixes model, quality and size rather than exposing them, and so does Po.

The result includes an inline PNG and a save hint. Po saves `<call>.png` in the session temporary directory’s `images/` folder when available, otherwise in `<poHome>/generated_images/<session>/`. Existing files are never overwritten. A save failure returns the image with a warning. Output is limited to 32 MiB. Details record each local input file as `{ path, sha256 }` of the bytes read, and the card lists them.

In code mode, `imagegen.generate` also shows each image to the model when the exec run returns. When the run's image limit refuses one, the result carries `modelVisibilityWarning` and the image stays saved.

Quota, account denial, and network failures are returned without retrying. Quota failures retain a validated request ID when supplied. Recognized usage-limit responses include `failure: { kind: 'usage_limit_exceeded', limitId: 'image_gen' | 'imagegen_premium', resetsAt? }`, with reset time in Unix seconds. Other failures name the HTTP status and the backend's reason when it gives one. Cancelling propagates the abort signal. Model/quality/size selection and MCP are not included.

## Code mode

When code mode is bound, the package registers the `imagegen` namespace (`imagegen.generate(prompt, { transparentBackground?, referencedImagePaths?, numLastImagesToInclude? })`) and withdraws the `imagegen` tool, so the model sees one surface. Success resolves to `{ savedPath }` or `{ saveWarning }`, optionally with `modelVisibilityWarning`; quota failure resolves to `{ error, requestId?, failure? }`. Other errors throw. Both surfaces run the same generate, save and artifact-copy path, and Po Home draws namespace calls with the tool's image card. The pinned `codemode-how-to-image-gen` skill teaches its use.

## Structure and lifecycle

The generated server entry discovers the routed `root.server.ts`, which builds the tool and registers the code-mode namespace, and the `imagegen.server.ts` tool that reads it. The `poWeb` and `poNative` entries discover the matching `imagegen.web.tsx` and `imagegen.native.tsx` renderers and help guides. Tool execution uses the host's provider-neutral `imageGeneration` capability; extensions never receive tokens or headers. The host guards readiness and disposal, and refreshes existing OAuth credentials per call.

## Development

Run `pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-image-gen` from the repository root.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
