import { Schema } from 'effect';

export const pluginTierSchema = Schema.Literals(['core', 'foundation', 'default', 'mode', 'plugin']);
export type PluginTier = typeof pluginTierSchema.Type;

const metadataText = Schema.String.check(Schema.isBetweenLength(1, 1024)).check(Schema.isPattern(/^[^<>\p{Cc}]+$/u));
const contribution = { packageName: metadataText, name: metadataText };

export const pluginCatalogLayerSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String,
  category: Schema.String.check(Schema.isMinLength(1)),
  icon: Schema.String.check(Schema.isMinLength(1)),
  /** The plugin's own logo, embedded by the release from the package's `poPlugin.logo`. Drawn as an image only. */
  logo: Schema.optional(
    Schema.String.check(Schema.isPattern(/^data:image\/(?:svg\+xml|png);base64,[A-Za-z0-9+/]+=*$/u)),
  ),
  packages: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        name: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
        version: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
        integrity: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
      }),
    ),
  ),
  developer: Schema.optional(metadataText),
  requirements: Schema.optional(Schema.mutable(Schema.Array(metadataText)).check(Schema.isMaxLength(64))),
  tools: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          ...contribution,
          kind: Schema.Literals(['tool', 'namespace']),
          description: Schema.optional(metadataText),
          operations: Schema.optional(
            Schema.mutable(Schema.Array(Schema.Struct({ name: metadataText, description: metadataText }))).check(
              Schema.isMaxLength(256),
            ),
          ),
          members: Schema.optional(Schema.mutable(Schema.Array(metadataText)).check(Schema.isMaxLength(256))),
        }),
      ),
    ).check(Schema.isMaxLength(256)),
  ),
  skills: Schema.optional(
    Schema.mutable(Schema.Array(Schema.Struct({ ...contribution, description: metadataText }))).check(
      Schema.isMaxLength(256),
    ),
  ),
  publisher: Schema.String.check(Schema.isMinLength(1)),
  tier: Schema.mutableKey(pluginTierSchema),
});

/** Trusted distribution data, never metadata supplied by an installed plugin. */
export const pluginCatalogSchema = Schema.Struct({
  packageTiers: Schema.Record(Schema.String, pluginTierSchema),
  layers: Schema.mutable(Schema.Array(pluginCatalogLayerSchema)),
});
export type PluginCatalog = typeof pluginCatalogSchema.Type;

/** Only the first-party catalog can grant placement in Settings. */
export function tierOf(packageName: string, catalog: PluginCatalog): PluginTier {
  if (Object.hasOwn(catalog.packageTiers, packageName)) return catalog.packageTiers[packageName] ?? 'plugin';
  return catalog.layers.find((layer) => layer.packages.some((member) => member.name === packageName))?.tier ?? 'plugin';
}
