/**
 * Signs the Mach-O binaries inside the desktop runtime artifact.
 *
 * electron-builder signs the app bundle and unpacked files, but the staged
 * native addons and executables still need explicit hardened-runtime signing
 * before the enclosing bundle is signed. Signing happens deepest-first because
 * signing an inner file afterwards would invalidate the outer signature.
 */
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MACH_O_MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

function isMachO(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    if (fs.readSync(handle, header, 0, 4, 0) < 4) return false;
    return MACH_O_MAGIC.has(header.readUInt32BE(0)) || MACH_O_MAGIC.has(header.readUInt32LE(0));
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function collect(directory, found = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collect(entryPath, found);
      continue;
    }
    if (entry.isFile() && isMachO(entryPath)) found.push(entryPath);
  }
  return found;
}

const depth = (filePath) => filePath.split(path.sep).length;

function sha512Integrity(filePath) {
  return `sha512-${crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64')}`;
}

function refreshCatalogPins(catalogDirectory, repacked) {
  if (repacked.size === 0) return;
  const indexPath = path.join(catalogDirectory, 'index.json');
  if (!fs.existsSync(indexPath)) return;
  const catalog = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const packages = catalog?.packages;
  const layers = catalog?.pluginCatalog?.layers;
  if (!packages || typeof packages !== 'object' || !Array.isArray(layers)) return;
  let updated = false;
  for (const layer of layers) {
    if (!layer || !Array.isArray(layer.packages)) continue;
    for (const member of layer.packages) {
      if (!member || typeof member.name !== 'string') continue;
      const archive = packages[member.name]?.archive;
      if (typeof archive !== 'string') continue;
      const integrity = repacked.get(archive);
      if (integrity === undefined || member.integrity === integrity) continue;
      member.integrity = integrity;
      updated = true;
    }
  }
  if (!updated) return;
  const temporary = path.join(catalogDirectory, `.index-${process.pid}-${Date.now()}.json.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(catalog, null, 2)}\n`);
    fs.renameSync(temporary, indexPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// Apple also inspects the offline package archives used by first-run sync.
function signCatalogArchives(catalogDirectory, signBinary) {
  let signed = 0;
  const repacked = new Map();
  for (const entry of fs.readdirSync(catalogDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.tgz')) continue;
    const archive = path.join(catalogDirectory, entry.name);
    const temporary = fs.mkdtempSync(path.join(catalogDirectory, '.sign-'));
    try {
      execFileSync('tar', ['-xzf', archive, '-C', temporary]);
      const binaries = collect(temporary).sort((left, right) => depth(right) - depth(left));
      if (binaries.length === 0) continue;
      for (const binary of binaries) signBinary(binary);
      const replacement = path.join(temporary, 'signed.tgz');
      execFileSync('tar', ['--no-xattrs', '-czf', replacement, '-C', temporary, 'package']);
      fs.renameSync(replacement, archive);
      repacked.set(entry.name, sha512Integrity(archive));
      signed += binaries.length;
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
  refreshCatalogPins(catalogDirectory, repacked);
  return signed;
}
exports.signCatalogArchives = signCatalogArchives;

// Builder's bundled signer follows runtime symlinks before applying signIgnore. v2 uses lstat.
exports.sign = async function signApp(options) {
  const { sign } = await import('@electron/osx-sign');
  await sign(options);
};

exports.default = async function signHubBinaries(context) {
  // Preserve the package manager's relative symlinks and nested node_modules before signing.
  const resources = context.packager.getResourcesDir(context.appOutDir);
  fs.cpSync(path.join(__dirname, '../build/runtime/prebuilt'), path.join(resources, 'runtime/prebuilt'), {
    recursive: true,
    verbatimSymlinks: true,
  });
  if (context.electronPlatformName !== 'darwin') return;

  const identity = process.env.CSC_NAME ?? process.env.APPLE_SIGNING_IDENTITY;
  if (identity === undefined || identity === '') {
    console.log('[sign-hub] no signing identity, leaving the payload unsigned');
    return;
  }

  const resourcesDirectory = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents',
    'Resources',
  );
  const runtimeDirectory = path.join(resourcesDirectory, 'runtime');
  const nativeDirectory = path.join(resourcesDirectory, 'native');
  const helpers = ['po-computer-use-helper', 'po-computer-use-sound', 'po-computer-use-recorder'].map((name) =>
    path.join(nativeDirectory, name),
  );
  const agentDesktop = ['agent-desktop', 'agent-desktop-macos-helper'].map((name) => path.join(nativeDirectory, name));
  if (!fs.existsSync(runtimeDirectory)) throw new Error(`The desktop runtime is missing at ${runtimeDirectory}`);
  for (const binary of [...helpers, ...agentDesktop]) {
    if (!fs.existsSync(binary) || !isMachO(binary))
      throw new Error(`The macOS native executable is missing or invalid at ${binary}`);
  }

  const runtimeEntitlements = path.join(__dirname, '..', 'resources', 'entitlements.mac.plist');
  const helperEntitlements = path.join(__dirname, '..', 'resources', 'entitlements.helper.mac.plist');
  const runtimeBinaries = collect(runtimeDirectory);
  if (runtimeBinaries.length === 0)
    throw new Error(`The packaged app has no signable runtime payload at ${runtimeDirectory}`);
  const binaries = [...runtimeBinaries, ...helpers, ...agentDesktop].sort((left, right) => depth(right) - depth(left));

  const signBinary = (binary, entitlements) => {
    const result = spawnSync(
      'codesign',
      [
        '--sign',
        identity,
        '--force',
        '--timestamp',
        '--options',
        'runtime',
        ...(entitlements === undefined ? [] : ['--entitlements', entitlements]),
        binary,
      ],
      { stdio: 'inherit' },
    );
    if (result.status !== 0) throw new Error(`codesign failed for ${binary}`);
    const verification = spawnSync('codesign', ['--verify', '--strict', '--verbose=2', binary], { stdio: 'inherit' });
    if (verification.status !== 0) throw new Error(`Developer ID signature validation failed for ${binary}`);
  };
  for (const binary of binaries) {
    signBinary(
      binary,
      helpers.includes(binary) ? helperEntitlements : agentDesktop.includes(binary) ? undefined : runtimeEntitlements,
    );
  }
  const archived = signCatalogArchives(path.join(runtimeDirectory, 'catalog'), (binary) =>
    signBinary(binary, runtimeEntitlements),
  );

  console.log(`[sign-hub] signed ${String(binaries.length)} native files and ${String(archived)} archived binaries`);
};
