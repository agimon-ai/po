import { isAgentPluginRootManifest } from '@agimon-ai/po-config/domains';
import { exactPackageVersion, npmPackageName, readBoundedBody } from '@agimon-ai/po-core/verifiedArchive';

import type { NormalizedAgentArchive } from './type';
import { readBoundedZip } from './zip';

const MANIFEST_PATHS = [
  'plugin.json',
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
];
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TAR_BYTES = 64 * 1024 * 1024;
const MAX_TGZ_BYTES = 32 * 1024 * 1024;
const BLOCK = 512;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Deterministic ustar, all files mode 0644, uid/gid/mtime zero. No input npm metadata survives. */
function npmTar(files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>): Uint8Array<ArrayBuffer>[] {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = BLOCK * 2;
  for (const [relative, body] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    let name = `package/${relative}`;
    let prefix = '';
    if (encoder.encode(name).length > 100) {
      const slash = name.lastIndexOf('/');
      prefix = name.slice(0, slash);
      name = name.slice(slash + 1);
    }
    if (encoder.encode(name).length > 100 || encoder.encode(prefix).length > 155)
      throw new Error('Agent archive path is too long.');
    size += BLOCK + Math.ceil(body.length / BLOCK) * BLOCK;
    if (size > MAX_TAR_BYTES) throw new Error('Normalized archive exceeds the expanded size limit.');
    const header = new Uint8Array(BLOCK);
    const octal = (value: number, offset: number, width: number) => {
      header.set(encoder.encode(`${value.toString(8).padStart(width - 1, '0')}\0`), offset);
    };
    header.set(encoder.encode(name));
    octal(0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(body.length, 124, 12);
    octal(0, 136, 12);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.set(encoder.encode('ustar'), 257);
    header.set(encoder.encode('00'), 263);
    header.set(encoder.encode(prefix), 345);
    octal(
      header.reduce((sum, byte) => sum + byte, 0),
      148,
      8,
    );
    chunks.push(header, body, new Uint8Array((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  chunks.push(new Uint8Array(BLOCK * 2));
  return chunks;
}

/** The one manifest Desktop activation reads. A root plugin.json counts only with the Agent Plugins schema. */
export function agentManifest(files: ReadonlyMap<string, Uint8Array>, root = ''): Record<string, unknown> {
  const candidates = MANIFEST_PATHS.filter((path) => files.has(root + path));
  if (candidates.length !== 1) throw new Error('An agent archive requires exactly one plugin manifest.');
  const text = decoder.decode(files.get(root + candidates[0]!)!);
  if (candidates[0] === 'plugin.json' && !isAgentPluginRootManifest(text))
    throw new Error('A root plugin.json needs an Agent Plugins $schema, or Desktop cannot enable it.');
  const manifest: unknown = JSON.parse(text);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid agent manifest.');
  return manifest as Record<string, unknown>;
}
export async function normalizeAgentFiles(
  files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
): Promise<NormalizedAgentArchive> {
  const candidates = [...files.keys()].filter((path) =>
    MANIFEST_PATHS.some((manifest) => path === manifest || path.endsWith(`/${manifest}`)),
  );
  if (candidates.length !== 1) throw new Error('An agent ZIP requires exactly one plugin manifest.');
  const manifestPath = candidates[0]!;
  const root = MANIFEST_PATHS.includes(manifestPath) ? '' : manifestPath.slice(0, manifestPath.indexOf('/') + 1);
  if (!MANIFEST_PATHS.includes(manifestPath.slice(root.length)))
    throw new Error('Agent manifest must be at root or inside one wrapper folder.');
  if (root && [...files.keys()].some((path) => !path.startsWith(root)))
    throw new Error('Agent ZIP has files outside its wrapper folder.');
  const { name, version } = agentManifest(files, root);
  if (
    typeof name !== 'string' ||
    name.length > 214 ||
    !npmPackageName.test(name) ||
    typeof version !== 'string' ||
    version.length > 128 ||
    !exactPackageVersion.test(version)
  ) {
    throw new Error('The agent manifest requires an exact npm name and version.');
  }
  const normalized = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [path, body] of files) {
    const relative = path.slice(root.length);
    if (['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc'].includes(relative.split('/')[0]!))
      continue;
    normalized.set(relative, body);
  }
  normalized.set('package.json', encoder.encode(`${JSON.stringify({ name, version })}\n`));
  return { bytes: await packPluginFiles(normalized), name, version };
}

/** Pack a bounded, already checked set of relative paths without running package scripts. */
export async function packPluginFiles(
  files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
): Promise<Uint8Array<ArrayBuffer>> {
  // Stream tar headers and existing file buffers, never allocate another expanded archive in workerd.
  const chunks = npmTar(files)[Symbol.iterator]();
  const tar = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const next = chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
  return readBoundedBody(tar.pipeThrough(new CompressionStream('gzip')), MAX_TGZ_BYTES);
}

/** Accept one agent manifest at root or inside one wrapper folder. Package identity comes only from it. */
export async function normalizeAgentZip(bytes: Uint8Array): Promise<NormalizedAgentArchive> {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for await (const member of readBoundedZip(bytes, { fileBytes: MAX_FILE_BYTES, entries: 4095 })) {
    if (!member.directory) files.set(member.path, member.bytes);
  }
  return normalizeAgentFiles(files);
}
