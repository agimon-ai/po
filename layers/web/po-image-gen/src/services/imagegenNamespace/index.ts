import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { Check, Errors } from 'typebox/value';

import { IMAGEGEN_NAME } from '../../constants/imagegen';
import { ImagegenParamsSchema } from '../../schemas/imagegen';
import type { ImagegenDetails } from '../imagegenTool/type';
import type { ImagegenNamespaceOptions } from './type';

const DECLARATIONS = `interface ImagegenOptions {
  /** Ask for a transparent background. */
  transparentBackground?: boolean;
  /**
   * Up to five absolute local PNG, JPEG, WebP or GIF paths to edit; a GIF is sent as its first frame.
   * Omit both reference options for a new image.
   */
  referencedImagePaths?: string[];
  /**
   * Edit the last 1 to 5 images from the conversation instead, for targets with no local path.
   * Use the smallest count that covers every target. Never together with referencedImagePaths.
   */
  numLastImagesToInclude?: number;
}

interface ImagegenResult {
  /** Where the PNG was saved. Absent when saving or generation failed. */
  savedPath?: string;
  saveWarning?: string;
  /** A generation failure, not a save warning. Do not retry quota failures. */
  error?: string;
  requestId?: string;
  failure?: { kind: 'usage_limit_exceeded'; limitId: 'image_gen' | 'imagegen_premium'; resetsAt?: number };
  /** Why the model did not get to see the image, such as this exec already returning 4 images or 5 MB. */
  modelVisibilityWarning?: string;
}

declare const imagegen: {
  /**
   * Generates or edits one image with the person's ChatGPT sign-in. The cockpit shows it as an image card, and
   * the model sees it with this exec's output; no image() call is needed.
   */
  generate(prompt: string, options?: ImagegenOptions): Promise<ImagegenResult>;
};`;

/** Image generation for code mode: the `imagegen` tool as one method, so scripts can make images in a loop. */
export function createImagegenNamespace(options: ImagegenNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'imagegen',
    // Calls an external image service and saves the result.
    access: { effect: 'write' },
    guide: 'codemode-how-to-image-gen',
    summary:
      'Generate or edit images with the ChatGPT sign-in. Returns a saved path, a save warning, or a structured quota error, and shows the image to the model.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.context.sessionId)
        throw new Error('Imagegen namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const generate = async (prompt: unknown, settings?: unknown) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Imagegen namespace run is disposed.');
        const extra = typeof settings === 'object' && settings !== null ? (settings as Record<string, unknown>) : {};
        const params = {
          prompt,
          ...(extra.transparentBackground === undefined ? {} : { transparent_background: extra.transparentBackground }),
          ...(extra.referencedImagePaths === undefined ? {} : { referenced_image_paths: extra.referencedImagePaths }),
          ...(extra.numLastImagesToInclude === undefined
            ? {}
            : { num_last_images_to_include: extra.numLastImagesToInclude }),
        };
        if (!Check(ImagegenParamsSchema, params)) {
          const [first] = Errors(ImagegenParamsSchema, params);
          throw new TypeError(
            `Invalid imagegen arguments${first ? `: ${first.instancePath || '/'} ${first.message}` : ''}. Call imagegen.generate(prompt, options?) with the prompt string first.`,
          );
        }
        const started = Date.now();
        const record = { name: 'imagegen.generate', tool: IMAGEGEN_NAME, args: params };
        let result: Awaited<ReturnType<typeof options.tool.execute>>;
        try {
          result = await options.tool.execute(
            crypto.randomUUID(),
            params,
            run.signal,
            undefined,
            codemodeToolContext(options.context),
          );
          run.record?.({ ...record, ok: !result.isError, ms: Date.now() - started, result });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          run.record?.({ ...record, ok: false, ms: Date.now() - started, error: message });
          throw error instanceof Error ? error : new Error(message, { cause: error });
        }
        const details = result.details as ImagegenDetails;
        if (result.isError) {
          return {
            error: result.content
              .filter((block) => block.type === 'text')
              .map((block) => block.text)
              .join('\n'),
            ...(details.requestId ? { requestId: details.requestId } : {}),
            ...(details.failure ? { failure: { ...details.failure } } : {}),
          };
        }
        // After the try: a full exec output must never fail or repeat a paid generation.
        const image = result.content.find((block) => block.type === 'image');
        const shown =
          image &&
          (run.emitImage?.({ data: image.data, mimeType: image.mimeType }) ?? {
            emitted: false,
            warning: 'This host does not show code-mode images to the model.',
          });
        return {
          ...(details.savedPath ? { savedPath: details.savedPath } : { saveWarning: details.saveWarning }),
          ...(shown && !shown.emitted ? { modelVisibilityWarning: shown.warning } : {}),
        };
      };
      const members: Record<string, unknown> = Object.create(null);
      members.generate = generate;
      return members;
    },
  };
}
