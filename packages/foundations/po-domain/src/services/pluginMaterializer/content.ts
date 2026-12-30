import { archiveIntegrity, verifiedArchiveFiles, type VerifiedArchiveLimits } from '@agimon-ai/po-core/verifiedArchive';
const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
function optionalManifestString(manifest: Record<string, unknown>, key: string): string | undefined {
  const value = manifest[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseManifest(text: string, rootManifest: boolean) {
  const manifest = JSON.parse(text) as unknown;
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error('manifest must contain a JSON object');
  }
  const record = manifest as Record<string, unknown>;
  const agentPluginSchema = rootManifest && record.$schema === AGENT_PLUGIN_SCHEMA ? AGENT_PLUGIN_SCHEMA : undefined;
  const name = optionalManifestString(record, 'name');
  const version = optionalManifestString(record, 'version');
  const description = optionalManifestString(record, 'description');
  return {
    skillDiscovery: agentPluginSchema ? 'direct-children' : 'recursive',
    manifest: {
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
      ...(description ? { description } : {}),
      ...(agentPluginSchema ? { agentPluginSchema } : {}),
    },
  } as const;
}
// Borrowers supply freshly admitted bytes. Neither authority nor staging is cached.
export function makePluginContent() {
  const manifests = new Map<string, ReturnType<typeof parseManifest>>();
  const archives = new Map<string, ReturnType<typeof verifiedArchiveFiles>>();
  return {
    async metadata(text: string, rootManifest: boolean) {
      if (text.length > 65536) return parseManifest(text, rootManifest);
      const key = await archiveIntegrity(new TextEncoder().encode(JSON.stringify([rootManifest, text])));
      let parsed = manifests.get(key);
      if (!parsed) {
        parsed = parseManifest(text, rootManifest);
        if (manifests.size >= 64) manifests.delete(manifests.keys().next().value!);
        manifests.set(key, parsed);
      }
      return { ...parsed, manifest: { ...parsed.manifest } };
    },
    async archive(input: Uint8Array, integrity: string, limits?: VerifiedArchiveLimits) {
      const bytes = new Uint8Array(input);
      if ((await archiveIntegrity(bytes)) !== integrity)
        throw new Error('Package integrity mismatch or invalid release pin.');
      const key = JSON.stringify([integrity, limits]);
      let pending = archives.get(key);
      if (!pending) {
        pending = verifiedArchiveFiles(bytes, integrity, limits);
        if (archives.size >= 4) archives.delete(archives.keys().next().value!);
        archives.set(key, pending);
      }
      try {
        const files = await pending;
        return new Map(Array.from(files, ([name, data]) => [name, new Uint8Array(data)] as const));
      } catch (error) {
        if (archives.get(key) === pending) archives.delete(key);
        throw error;
      }
    },
  };
}
export type PluginContent = ReturnType<typeof makePluginContent>;
