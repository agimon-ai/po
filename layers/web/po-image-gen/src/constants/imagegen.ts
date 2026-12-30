export const IMAGEGEN_NAME = 'imagegen';
export const IMAGEGEN_DESCRIPTION =
  'Generate images from descriptions or edit up to five images using ChatGPT. Omit referenced_image_paths and num_last_images_to_include for a new image. Use referenced_image_paths when every target image has a local path; use num_last_images_to_include, the smallest count of recent conversation images that covers every target, only when one has no path. Never provide both. If neither covers every target, ask the person to attach the missing images again. Inspect reference images before editing. Image generation can take a few minutes. Originals are preserved; copy saved images when using another destination.';
export const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_REFERENCE_BYTES = 50 * 1024 * 1024;
// 4096 x 4096: one RGBA canvas stays at 64 MiB however small the GIF file is.
export const MAX_GIF_PIXELS = 16_777_216;
// Multiple of three so native can concatenate Base64 chunks without decoding them.
export const IMAGE_ARTIFACT_CHUNK_BYTES = 768 * 1024;

/** The unified OpenAI Codex sign-in image generation uses, as the host's provider list names it. */
export const CODEX_PROVIDER = 'openai-codex';
