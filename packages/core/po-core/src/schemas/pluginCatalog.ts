import { z } from 'zod';

export const pluginTierSchema = z.enum(['core', 'foundation', 'default', 'mode', 'plugin']);
export type PluginTier = z.infer<typeof pluginTierSchema>;

const metadataText = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^<>\p{Cc}]+$/u);
const contribution = { packageName: metadataText, name: metadataText };

export const pluginCatalogLayerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  category: z.string().min(1),
  icon: z.string().min(1),
  /** The plugin's own logo, embedded by the release from the package's `poPlugin.logo`. Drawn as an image only. */
  logo: z
    .string()
    .regex(/^data:image\/(?:svg\+xml|png);base64,[A-Za-z0-9+/]+=*$/u)
    .optional(),
  packages: z.array(
    z.object({
      name: z.string().min(1).optional(),
      version: z.string().min(1).optional(),
      integrity: z.string().min(1).optional(),
    }),
  ),
  developer: metadataText.optional(),
  requirements: z.array(metadataText).max(64).optional(),
  tools: z
    .array(
      z.object({
        ...contribution,
        kind: z.enum(['tool', 'namespace']),
        description: metadataText.optional(),
        operations: z
          .array(z.object({ name: metadataText, description: metadataText }))
          .max(256)
          .optional(),
        members: z.array(metadataText).max(256).optional(),
      }),
    )
    .max(256)
    .optional(),
  skills: z
    .array(z.object({ ...contribution, description: metadataText }))
    .max(256)
    .optional(),
  publisher: z.string().min(1),
  tier: pluginTierSchema,
});

/** Trusted distribution data, never metadata supplied by an installed plugin. */
export const pluginCatalogSchema = z.object({
  packageTiers: z.record(z.string(), pluginTierSchema),
  layers: z.array(pluginCatalogLayerSchema),
});
export type PluginCatalog = z.infer<typeof pluginCatalogSchema>;

/** Only the first-party catalog can grant placement in Settings. */
export function tierOf(packageName: string, catalog: PluginCatalog): PluginTier {
  if (Object.hasOwn(catalog.packageTiers, packageName)) return catalog.packageTiers[packageName] ?? 'plugin';
  return catalog.layers.find((layer) => layer.packages.some((member) => member.name === packageName))?.tier ?? 'plugin';
}
