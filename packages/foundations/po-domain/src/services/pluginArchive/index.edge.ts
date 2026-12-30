import { PluginSettingsError } from '../../dataTypes/pluginSettingsErrors';
import type { PluginSettingsView, PluginUploadPreview } from '../../types/webDomainSettings';
import { readBoundedZip } from '../agentArchive/zip';
import type { PluginSettingsHost } from '../pluginSettings';
import * as shared from './shared';
async function* textResources(bytes: Uint8Array) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const member of readBoundedZip(bytes, {
    entries: 256,
    fileBytes: 256 * 1024,
    expandedBytes: 4 * 1024 * 1024,
  })) {
    if (!member.directory) {
      const name = member.path;
      const manifest = /^(?:[^/]+\/)?(?:\.(?:claude|codex|cursor)-plugin\/)?plugin\.json$/u.test(name);
      if (!manifest && !/^(?:[^/]+\/)?(?:skills|agents)\/.+\.md$/u.test(name))
        throw new Error('Cloud plugins accept only manifests, skills and agents.');
      const text = decoder.decode(member.bytes);
      if (manifest) {
        const document = JSON.parse(text);
        if (document.hooks || document.mcpServers || document.mcp || document.extensions)
          throw new Error('Executable plugin configuration is unavailable.');
      }
    }
    yield member;
  }
}
function checkHome(host: PluginSettingsHost) {
  if (!host.homeDirectory?.startsWith('/'))
    throw new PluginSettingsError({ message: 'Missing tenant home.', status: 422 });
}
export async function inspectPluginArchive(host: PluginSettingsHost, bytes: Uint8Array): Promise<PluginUploadPreview> {
  checkHome(host);
  return shared.inspectPluginArchive(host, bytes, textResources);
}

export async function installPluginArchive(
  host: PluginSettingsHost,
  bytes: Uint8Array,
  domains: readonly string[],
  newDomain: string | undefined,
): Promise<PluginSettingsView> {
  checkHome(host);
  return shared.installPluginArchive(host, bytes, domains, newDomain, textResources);
}
