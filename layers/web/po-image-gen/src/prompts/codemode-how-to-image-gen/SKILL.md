---
name: codemode-how-to-image-gen
description: 'Generate or edit images with the ChatGPT sign-in through the imagegen namespace. Use when the person asks for an image, an edit of a local or attached image, or a batch of variations.'
---

# Generate images in code mode

`imagegen.generate(prompt, options?)` makes one image and resolves to `{ savedPath }`, or `{ saveWarning }` when the image was made but could not be saved. Quota failures resolve to `{ error, requestId?, failure? }`; other failures throw. The image is also shown to you when the script returns, so you can look at it before replying. Run `discover({ namespace: 'imagegen' })` for the exact types.

```ts
const { savedPath } = await imagegen.generate('A quiet landscape at dawn, watercolour', {
  transparentBackground: false,
});
return savedPath;
```

- Write a clear, specific `prompt`; blank prompts are refused.
- For a new image, omit both reference options and generate without asking again.
- To edit, pass `referencedImagePaths` (up to five absolute local PNG, JPEG, WebP or GIF paths) when every target image has a local path. A GIF sends only its first frame. Inspect an image you have not seen before editing it.
- Use `numLastImagesToInclude` (1 to 5) only when a target has no local path, such as an image the person pasted. Set it to the smallest count of recent conversation images that covers every target; it counts back from the newest image in user messages and tool results, so newer unrelated images can fall inside the window.
- Never pass both. If neither covers every target, ask the person to attach the missing images again.
- Each reference is limited to 20 MiB, 50 MiB in total.
- Set `transparentBackground: true` only when asked.
- Po Home shows every call as an image card that lists each local input file with its SHA-256, and each image is copied into the session's artifacts. You do not need to call `image()` to show it.
- One exec run shows you at most 4 images (5 MB). When an image is not shown, the result carries `modelVisibilityWarning`; the image is still saved, so do not generate it again. Generate in smaller batches if you need to see every image.
- For variations, loop over prompts in one script. Generation is slow and uses quota, so ask before making more than a few.
- Copy `savedPath` when the image belongs somewhere else, and keep the original.

## Flare vs. Sunburst

- **Flare (`gpt-image-2.6-flare`)** is tuned for fast iteration. It suits drafts, variations, and everyday edits. Po uses Flare with automatic quality, so low-quality public API timing is not a Po latency guarantee.
- **Sunburst (`gpt-image-2.6-sunburst`)** is tuned for detailed compositions and precise edits. OpenAI reports better detail and consistency across edits at medium or high quality. Po does not offer Sunburst or expose model and quality options. If someone requests Sunburst specifically, explain the limitation rather than silently substituting Flare.

The models have the same [public API token rates](https://developers.openai.com/api/docs/pricing?image-pricing-expanded=true). That does not imply equal cost per image or equal quota use through the ChatGPT sign-in. See [OpenAI’s model comparison](https://openai.com/index/introducing-images-2-6/).

## Errors

A ChatGPT subscription sign-in is required: Settings > Providers > OpenAI Codex. Account entitlement and quota still apply. If a call reports a sign-in, entitlement or quota error, tell the person and do not retry it this turn. Check the returned `error` before using `savedPath`; when available, `failure.limitId` distinguishes `image_gen` from `imagegen_premium` and `failure.resetsAt` is a Unix timestamp in seconds. Never invent a reset time when absent. A `saveWarning` or `modelVisibilityWarning` does not mean generation failed.
