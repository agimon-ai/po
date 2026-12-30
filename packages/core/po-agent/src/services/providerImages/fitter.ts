import type { ImageContent, Message } from '@earendil-works/pi-ai';
import { Effect, Exit, Scope, Semaphore } from 'effect';

/**
 * Pi's own cap. Providers reject the whole request when one image is larger than their
 * many-image limit (Anthropic: 2000px), so one oversized attachment breaks every later turn.
 */
export const MAX_DIMENSION = 2000;

/** Bytes of base64, Pi's default: headroom below Anthropic's 5 MB image limit. */
export const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;

/** Fits one image, or resolves `undefined` to keep it as it is. */
export type ImageResizer = (image: ImageContent) => Promise<ImageContent | undefined>;

// Each fitter owns one transform. MIME type is the other input besides base64 data.
async function imageKey(image: ImageContent): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(image.data));
  return String.fromCharCode(...new Uint8Array(digest)) + image.mimeType;
}

/**
 * Fits every image in a provider request with `resize`. Runs on the request, not on entry, so
 * images already stored in history (user attachments, tool results) are fixed too. An image that
 * cannot be resized (no image backend, undecodable) is kept as it is, as Pi does.
 *
 * The cache holds only the images of the latest request: an image compaction dropped from the
 * context is forgotten, so a long session does not keep every screenshot it ever sent.
 */
export function createImageFitter(
  resize: ImageResizer,
  signal?: AbortSignal,
): (messages: Message[]) => Promise<Message[]> {
  // Serialize overlapping requests too, so cache eviction cannot race another traversal.
  const permit = Semaphore.makeUnsafe(1);
  // Weak outputs can be reclaimed between turns without a session timer. A null
  // entry means unchanged: return the current attachment, never a previous original.
  let fitted = new Map<string, WeakRef<ImageContent> | null>();
  return async (messages) => {
    signal?.throwIfAborted();
    const scope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(Scope.provide(permit.takeScoped(1), scope), { signal });
      const seen = new Map<string, ImageContent | null>();
      const fit = async (image: ImageContent): Promise<ImageContent> => {
        const key = await imageKey(image);
        signal?.throwIfAborted();
        const previous = seen.get(key);
        if (previous !== undefined) return previous ?? image;
        const cached = fitted.get(key);
        let output = cached === null ? null : cached?.deref();
        if (output === undefined) {
          try {
            const resized = await resize(image);
            output = resized && resized !== image ? resized : null;
          } catch {
            // Keep the original on failure; the provider reports it if it is too large.
            output = null;
          }
        }
        seen.set(key, output);
        return output ?? image;
      };
      const result = messages.slice();
      for (const [index, message] of messages.entries()) {
        if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string') continue;
        let content = message.content;
        for (const [position, part] of message.content.entries()) {
          if (part.type !== 'image') continue;
          signal?.throwIfAborted();
          const resized = await fit(part);
          if (resized !== part) {
            if (content === message.content) content = message.content.slice();
            content[position] = resized;
          }
        }
        if (content !== message.content) result[index] = { ...message, content };
      }
      signal?.throwIfAborted();
      fitted = new Map();
      let remaining = MAX_IMAGE_BYTES;
      for (const [key, output] of seen) {
        const bytes = key.length + (output?.data.length ?? 0);
        if (bytes > remaining) continue;
        remaining -= bytes;
        fitted.set(key, output ? new WeakRef(output) : null);
      }
      return result;
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  };
}
