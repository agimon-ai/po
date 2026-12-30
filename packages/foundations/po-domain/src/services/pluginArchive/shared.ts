import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { findPluginManifestPathAsync } from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { PluginSettingsError } from '../../dataTypes/pluginSettingsErrors';
import {
  PLUGIN_UPLOAD_MAX_BYTES,
  type PluginSettingsView,
  type PluginUploadPreview,
} from '../../types/webDomainSettings';
import { readBoundedZip } from '../agentArchive/zip';
import {
  describePlugin,
  readPluginSettings,
  registerUploadedPlugin,
  uploadedPluginsDirectory,
  type PluginSettingsHost,
} from '../pluginSettings';

const io = BACKGROUND_CONTEXT;
/** Unpacking happens here, beside `~/.po/plugins` but outside every discovery root. */
const STAGING_DIRECTORY = 'plugin-uploads';
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function refuse(message: string): never {
  throw new PluginSettingsError({ message, status: 422 });
}

/** Writes the shared bounded ZIP reader's regular files beneath the fresh staging folder. */
type Reader = typeof readBoundedZip;
async function unpack(
  reader: Reader,
  { fs, path }: Pick<PluginSettingsHost, 'fs' | 'path'>,
  bytes: Uint8Array,
  target: string,
): Promise<void> {
  if (bytes.byteLength > PLUGIN_UPLOAD_MAX_BYTES) {
    throw new PluginSettingsError({ message: 'The archive is larger than 6 MB.', status: 413 });
  }
  try {
    for await (const member of reader(bytes)) {
      const destination = path.join(target, ...member.path.split('/'));
      if (member.directory) {
        getOrThrow(await fs.createDir(destination, { recursive: true }, io));
      } else {
        getOrThrow(await fs.createDir(path.dirname(destination), { recursive: true }, io));
        getOrThrow(await fs.writeFile(destination, member.bytes, io));
      }
    }
  } catch (error) {
    refuse(`The archive is not a zip Po can unpack: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The unpacked folder holding the manifest: the archive root, or its one top-level folder. */
async function pluginRoot(
  { fs, path }: Pick<PluginSettingsHost, 'fs' | 'path'>,
  unpacked: string,
): Promise<{ root: string; manifest: string }> {
  const atRoot = await findPluginManifestPathAsync(fs, unpacked, io, path);
  if (atRoot) return { root: unpacked, manifest: atRoot };
  const children = getOrThrow(await fs.listDir(unpacked, io)).filter((item) => item.kind === 'directory');
  if (children.length === 1) {
    const root = path.join(unpacked, children[0]!.name);
    const manifest = await findPluginManifestPathAsync(fs, root, io, path);
    if (manifest) return { root, manifest };
  }
  return refuse(
    'Po found no plugin manifest. A plugin folder has .codex-plugin/plugin.json, .claude-plugin/plugin.json, .cursor-plugin/plugin.json, or an Agent Plugins plugin.json.',
  );
}

interface StagedPlugin {
  readonly staging: string;
  readonly root: string;
  readonly preview: PluginUploadPreview;
}

/** Unpacks into a fresh staging folder and reads what the plugin is, without registering anything. */
async function stage(reader: Reader, host: PluginSettingsHost, bytes: Uint8Array): Promise<StagedPlugin> {
  const { path } = host;
  const staging = path.join(
    globalPoConfigDirectory(host.homeDirectory, host.environment, host.path),
    STAGING_DIRECTORY,
    crypto.randomUUID(),
  );
  getOrThrow(await host.fs.createDir(staging, { recursive: true }, io));
  try {
    await unpack(reader, host, bytes, staging);
    const { root, manifest } = await pluginRoot(host, staging);
    let document: Record<string, unknown>;
    try {
      const parsed = JSON.parse(getOrThrow(await host.fs.readTextFile(manifest, io))) as unknown;
      document =
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
    } catch {
      return refuse('The plugin manifest is not valid JSON.');
    }
    const text = (key: string) =>
      typeof document[key] === 'string' && document[key].trim() ? document[key].trim() : undefined;
    const name = text('name') ?? (root === staging ? undefined : path.basename(root));
    if (!name || !PLUGIN_NAME.test(name)) {
      refuse('The plugin needs a name made of letters, numbers, dots, dashes or underscores.');
    }
    const agentPlugin = path.basename(manifest) === 'plugin.json' && path.dirname(manifest) === root;
    const version = text('version');
    const description = text('description');
    return {
      staging,
      root,
      preview: {
        destination: path.join(uploadedPluginsDirectory(host), name),
        plugin: {
          name,
          ...(version ? { version } : {}),
          ...(description ? { description } : {}),
          origin: { kind: 'uploaded' },
          ...(await describePlugin(host, root, agentPlugin)),
          domains: [],
          enabled: true,
          deletable: true,
        },
      },
    };
  } catch (error) {
    getOrThrow(await host.fs.remove(staging, { recursive: true, force: true }, io));
    throw error;
  }
}

async function assertNameFree(host: PluginSettingsHost, preview: PluginUploadPreview): Promise<void> {
  const view = await readPluginSettings(host);
  const taken =
    view.plugins.some((plugin) => plugin.name === preview.plugin.name) ||
    getOrThrow(await host.fs.exists(preview.destination, io));
  if (taken) {
    throw new PluginSettingsError({
      message: `A plugin named ${preview.plugin.name} is already installed. Delete it first.`,
      status: 409,
    });
  }
}

/** Reads an uploaded archive and says what installing it would add. Nothing is kept. */
export async function inspectPluginArchive(
  host: PluginSettingsHost,
  bytes: Uint8Array,
  reader: Reader = readBoundedZip,
): Promise<PluginUploadPreview> {
  const staged = await stage(reader, host, bytes);
  try {
    await assertNameFree(host, staged.preview);
    return staged.preview;
  } finally {
    getOrThrow(await host.fs.remove(staged.staging, { recursive: true, force: true }, io));
  }
}

/**
 * Installs an uploaded archive into `~/.po/plugins/<name>` and records it in your domains.yaml:
 * in the chosen domains, or standalone and on when none are chosen. A refused record removes the folder.
 */
export async function installPluginArchive(
  host: PluginSettingsHost,
  bytes: Uint8Array,
  domains: readonly string[],
  newDomain: string | undefined,
  reader: Reader = readBoundedZip,
): Promise<PluginSettingsView> {
  const staged = await stage(reader, host, bytes);
  const { destination } = staged.preview;
  try {
    await assertNameFree(host, staged.preview);
    getOrThrow(await host.fs.createDir(host.path.dirname(destination), { recursive: true }, io));
    getOrThrow(await host.fs.renameFile(staged.root, destination, io));
  } finally {
    getOrThrow(await host.fs.remove(staged.staging, { recursive: true, force: true }, io));
  }
  try {
    return await registerUploadedPlugin(host, staged.preview.plugin.name, domains, newDomain);
  } catch (error) {
    getOrThrow(await host.fs.remove(destination, { recursive: true, force: true }, io));
    throw error;
  }
}
