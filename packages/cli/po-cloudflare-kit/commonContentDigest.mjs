import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function hashFiles(rootDir, relativePaths) {
  const digest = createHash('sha256');
  for (const rel of [...relativePaths].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    digest
      .update(rel)
      .update('\0')
      .update(fs.readFileSync(path.join(rootDir, rel)))
      .update('\0');
  }
  return digest.digest('hex');
}

function collectFiles(baseDir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(path.join(baseDir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) results.push(...collectFiles(baseDir, rel));
    else results.push(rel);
  }
  return results;
}

export function commonDigest(distRoot, compositionDigest, containerIdentity) {
  const bundleFiles = collectFiles(distRoot).filter(
    (rel) => !rel.startsWith('wrangler.') && rel !== 'deploy-manifest.json',
  );
  return createHash('sha256')
    .update(compositionDigest)
    .update(hashFiles(distRoot, bundleFiles))
    .update('\0')
    .update(JSON.stringify(containerIdentity))
    .digest('hex');
}
