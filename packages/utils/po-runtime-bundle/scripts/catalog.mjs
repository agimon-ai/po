import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { SUPPORTED_DESKTOP_TARGETS } from './desktopTarget.mjs';

export function archiveFilename(entry) {
  return `${entry.name.replace(/^@/u, '').replace('/', '-')}-${entry.version}.tgz`;
}

export function sha512Integrity(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

export function loadCandidateManifest(tarballDir) {
  const manifestPath = path.join(tarballDir, 'candidate-manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const byName = new Map();
  for (const item of parsed.packages ?? []) byName.set(item.name, item);
  return byName;
}

export function readVerifiedCandidateTarball(entry, tarballDir, candidateManifest) {
  const filename = archiveFilename(entry);
  const sourcePath = path.join(tarballDir, filename);
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Missing candidate tarball for ${entry.name}@${entry.version}: ${sourcePath}`);
  }
  const bytes = fs.readFileSync(sourcePath);
  const integrity = sha512Integrity(bytes);
  const expected = candidateManifest?.get(entry.name);
  if (candidateManifest && !expected) {
    throw new Error(`Candidate manifest is missing ${entry.name}`);
  }
  if (expected) {
    if (expected.version !== entry.version) {
      throw new Error(
        `Candidate manifest version drift for ${entry.name}: expected ${expected.version}, got ${entry.version}`,
      );
    }
    if (expected.filename && expected.filename !== filename) {
      throw new Error(
        `Candidate manifest filename drift for ${entry.name}: expected ${expected.filename}, got ${filename}`,
      );
    }
    if (expected.sha512 !== integrity) {
      throw new Error(
        `Candidate tarball SHA-512 drift for ${entry.name}@${entry.version}: expected ${expected.sha512}, got ${integrity}`,
      );
    }
  }
  return { filename, sourcePath, bytes, integrity };
}

/** Materialize the build-time catalogue from exact registry releases or verified local candidates. */
export function stageCatalog(outDir, target, tarballDir = process.env.PO_PUBLIC_CANDIDATE_TARBALL_DIR) {
  if (!SUPPORTED_DESKTOP_TARGETS.includes(target)) throw new Error('Unsupported desktop target: ' + target);
  const catalog = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../dist', target + '.json'), 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });
  const entries = Object.entries(catalog.packages).map(([name, entry]) => ({ name, version: entry.version }));
  if (!tarballDir) {
    execFileSync(
      'npm',
      [
        'pack',
        '--ignore-scripts',
        '--pack-destination',
        outDir,
        ...entries.map(({ name, version }) => name + '@' + version),
      ],
      { stdio: 'inherit' },
    );
  }
  const manifest = tarballDir ? loadCandidateManifest(tarballDir) : null;
  const integrity = new Map();
  for (const entry of entries) {
    const archive = readVerifiedCandidateTarball(entry, tarballDir || outDir, manifest);
    if (tarballDir) fs.copyFileSync(archive.sourcePath, path.join(outDir, archive.filename));
    catalog.packages[entry.name].archive = archive.filename;
    integrity.set(entry.name, archive.integrity);
  }
  for (const layer of catalog.pluginCatalog.layers) {
    for (const member of layer.packages) member.integrity = integrity.get(member.name);
  }
  fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(catalog, null, 2) + '\n');
}
