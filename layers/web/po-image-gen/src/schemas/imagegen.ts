import { type Static, Type } from 'typebox';

export const ImagegenParamsSchema = Type.Object(
  {
    prompt: Type.String({ minLength: 1, description: 'Describe the image to generate or changes to make.' }),
    transparent_background: Type.Optional(Type.Boolean({ description: 'Use a transparent background.' })),
    referenced_image_paths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        maxItems: 5,
        description: 'Absolute paths of local PNG, JPEG, WebP or GIF images to edit. A GIF sends its first frame.',
      }),
    ),
    num_last_images_to_include: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 5,
        description:
          'Edit the most recent conversation images instead, counting back from the newest. Use only when a target image has no local path; never with referenced_image_paths.',
      }),
    ),
  },
  { additionalProperties: false },
);

export type ImagegenParams = Static<typeof ImagegenParamsSchema>;
