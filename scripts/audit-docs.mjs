import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const errors = [];

const trackedFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 10 * 1024 * 1024,
})
  .split('\0')
  .filter((file) => file && fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile());

// Discover workspace package roots and manifests.
const packageRoots = new Map();
for (const file of trackedFiles) {
  if (path.basename(file) !== 'package.json') continue;
  if (file === 'package.json' || file.includes('/tests/fixtures/') || file.includes('/templates/')) continue;
  const dir = path.dirname(file);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    packageRoots.set(dir, manifest);
  } catch (error) {
    errors.push(`Unreadable package manifest ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function owningPackage(relativeFile) {
  let bestDir;
  for (const dir of packageRoots.keys()) {
    if (relativeFile === dir || relativeFile.startsWith(`${dir}/`)) {
      if (!bestDir || dir.length > bestDir.length) bestDir = dir;
    }
  }
  return bestDir ? { dir: bestDir, manifest: packageRoots.get(bestDir) } : undefined;
}

function isAlwaysShippedRootFile(relativeInsidePkg) {
  if (relativeInsidePkg.includes('/')) return false;
  return /^(?:package\.json|readme(?:\.[^/]+)?|licen[cs]e(?:\.[^/]+)?)$/iu.test(relativeInsidePkg);
}

function isShippedByFiles(relativeInsidePkg, filesField) {
  if (!Array.isArray(filesField)) return true;
  if (isAlwaysShippedRootFile(relativeInsidePkg)) return true;
  const clean = relativeInsidePkg.replace(/^\.\//u, '').replace(/\/$/u, '');
  for (const rawEntry of filesField) {
    if (typeof rawEntry !== 'string' || rawEntry.startsWith('!')) continue;
    const entry = rawEntry.replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (clean === entry || clean.startsWith(`${entry}/`)) return true;
    if (entry.includes('*')) {
      const regex = new RegExp(
        `^${entry
          .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
          .replace(/\*\*/gu, '.*')
          .replace(/\*/gu, '[^/]*')}$`,
      );
      if (regex.test(clean)) return true;
    }
  }
  return false;
}

function stripCode(markdown) {
  const lines = markdown.split('\n');
  const out = [];
  let fence;
  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/u);
    if (match) {
      if (!fence) {
        fence = match[1][0];
        out.push('');
        continue;
      }
      if (match[1][0] === fence) {
        fence = undefined;
        out.push('');
        continue;
      }
    }
    if (fence) {
      out.push('');
      continue;
    }
    // Strip inline backtick code spans on this line.
    out.push(line.replace(/(`+)[^`]*?\1/gu, (span) => ' '.repeat(span.length)));
  }
  return out.join('\n');
}

function githubSlug(headingText) {
  return headingText
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/[*_~]/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/gu, '-');
}

const headingCache = new Map();
function headingsFor(fullPath) {
  if (headingCache.has(fullPath)) return headingCache.get(fullPath);
  const slugs = new Set();
  const counts = new Map();
  const raw = fs.readFileSync(fullPath, 'utf8');
  const lines = raw.split('\n');
  let fence;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/u);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = undefined;
      continue;
    }
    if (fence) continue;
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/u);
    if (!match) continue;
    const base = githubSlug(match[1]);
    if (!base) continue;
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    slugs.add(count === 0 ? base : `${base}-${count}`);
  }
  headingCache.set(fullPath, slugs);
  return slugs;
}

// Rule 1: No committed docs/specs or docs/design scratchpads.
for (const file of trackedFiles) {
  if (/(?:^|\/)docs\/(?:specs|design)\//u.test(file)) {
    errors.push(`Forbidden committed design/spec scratchpad: ${file}`);
  }
}

// Rule 2: Publishable README.md presence.
for (const [dir, manifest] of packageRoots) {
  if (manifest.private === true) continue;
  const inWorkspacePkgGroup = /^(?:packages|layers)\/[^/]+\/[^/]+$/u.test(dir);
  const declaresReadme = Array.isArray(manifest.files) && manifest.files.includes('README.md');
  if (inWorkspacePkgGroup || declaresReadme) {
    if (!fs.existsSync(path.join(root, dir, 'README.md'))) {
      errors.push(`Publishable package ${dir} is missing README.md`);
    }
  }
}

const isPublicDoc = (file) =>
  ['CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md'].includes(file) ||
  /^(?:docs|\.claude\/skills)\/.+\.md$/u.test(file);

// Rule 3: Em-dash guard in active docs, READMEs, skills, llms.txt, and helpGuides.ts.
const isEmDashChecked = (file) =>
  file === 'README.md' ||
  isPublicDoc(file) ||
  /(?:^|\/)README\.md$/u.test(file) ||
  /(?:^|\/)llms\.txt$/u.test(file) ||
  /\/src\/prompts\/.+\.md$/u.test(file) ||
  /\/_lib\/helpGuides\.ts$/u.test(file);

for (const file of trackedFiles) {
  if (!isEmDashChecked(file)) continue;
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  if (text.includes('\u2014')) {
    errors.push(`Em dash (U+2014) found in ${file}`);
  }
}

// Rule 4: Internal leak guard (.tmp/design/, .build/style-review/, public-packages-internals/).
const tmpDesignAllowlist = new Set([
  'plugins/design/skills/design-workflow/SKILL.md',
  'layers/dev/po-style-system/README.md',
]);
const leakChecks = [
  { pattern: /\.tmp\/design\//u, label: '.tmp/design/' },
  { pattern: /\.build\/style-review\//u, label: '.build/style-review/' },
  { pattern: /public-packages-internals\//u, label: 'public-packages-internals/' },
];

function isLeakChecked(file) {
  if (file.endsWith('/CHANGELOG.md') || file === 'CHANGELOG.md' || file.includes('/tests/fixtures/')) return false;
  if (file === 'README.md' || isPublicDoc(file)) {
    return true;
  }
  if (/(?:^|\/)(?:README\.md|llms\.txt)$/u.test(file)) return true;
  if (/\/src\/prompts\/.+\.md$/u.test(file)) return true;
  const owner = owningPackage(file);
  if (owner && file.endsWith('.md')) {
    const inside = file.slice(owner.dir.length + 1);
    if (inside.startsWith('docs/') && isShippedByFiles(inside, owner.manifest.files)) return true;
  }
  return false;
}

for (const file of trackedFiles) {
  if (!isLeakChecked(file)) continue;
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  for (const { pattern, label } of leakChecks) {
    if (label === '.tmp/design/' && tmpDesignAllowlist.has(file)) continue;
    if (pattern.test(text)) {
      errors.push(`Leaked internal path (${label}) in ${file}`);
    }
  }
}

// Rule 5: Markdown link and anchor validation.
function isLinkChecked(file) {
  if (file.includes('/tests/fixtures/')) return false;
  if (file === 'AGENTS.md' || file === 'README.md' || isPublicDoc(file)) {
    return true;
  }
  return /(?:^|\/)(?:README\.md|llms\.txt)$/u.test(file);
}

for (const file of trackedFiles) {
  if (!isLinkChecked(file)) continue;
  const fullPath = path.join(root, file);
  const owner = owningPackage(file);
  const isPublishablePkg = owner !== undefined && owner.manifest.private !== true;
  const stripped = stripCode(fs.readFileSync(fullPath, 'utf8'));
  const linkRegex = /(?<!!)\[[^\]]*\]\(([^)\n]+)\)/gu;
  for (const match of stripped.matchAll(linkRegex)) {
    let rawTarget = match[1].trim();
    if (rawTarget.startsWith('<') && rawTarget.endsWith('>')) rawTarget = rawTarget.slice(1, -1).trim();
    rawTarget = rawTarget.replace(/\s+["'][^"']*["']$/u, '').trim();
    if (!rawTarget || /^(?:https?:|mailto:|tel:|data:|artifact:)/iu.test(rawTarget)) continue;

    const hashIndex = rawTarget.indexOf('#');
    const pathPart = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? undefined : rawTarget.slice(hashIndex + 1);

    let targetPath;
    if (!pathPart) {
      targetPath = fullPath;
    } else {
      const decoded = decodeURIComponent(pathPart);
      targetPath = path.resolve(path.dirname(fullPath), decoded);
      if (!file.startsWith('internal/')) {
        const relFromRoot = path.relative(root, targetPath).split(path.sep).join('/');
        if (
          relFromRoot === 'internal' ||
          relFromRoot.startsWith('internal/') ||
          relFromRoot === 'apps' ||
          (relFromRoot.startsWith('apps/') &&
            !(file.startsWith('apps/desktop/') && relFromRoot.startsWith('apps/desktop/')))
        ) {
          errors.push(`Public doc links into internal path in ${file}: ${rawTarget}`);
          continue;
        }
      }
      if (!fs.existsSync(targetPath)) {
        errors.push(`Broken relative link in ${file}: ${rawTarget}`);
        continue;
      }
      if (isPublishablePkg) {
        const pkgAbs = path.join(root, owner.dir);
        const relFromPkg = path.relative(pkgAbs, targetPath);
        if (relFromPkg.startsWith('..') || path.isAbsolute(relFromPkg)) {
          errors.push(`Publishable package link escapes package root in ${file}: ${rawTarget}`);
          continue;
        }
        const normalizedInside = relFromPkg.split(path.sep).join('/');
        if (Array.isArray(owner.manifest.files) && !isShippedByFiles(normalizedInside, owner.manifest.files)) {
          errors.push(`Publishable package links unshipped file in ${file}: ${rawTarget}`);
          continue;
        }
      }
    }

    if (fragment) {
      const stat = fs.statSync(targetPath);
      if (stat.isFile() && /\.(?:md|txt)$/iu.test(targetPath)) {
        const slugs = headingsFor(targetPath);
        if (!slugs.has(fragment.toLowerCase())) {
          errors.push(`Broken anchor in ${file}: ${rawTarget}`);
        }
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`audit:docs found ${errors.length} issue(s):\n${errors.map((e) => `- ${e}`).join('\n')}`);
  process.exit(1);
}

console.log(`audit:docs passed (${trackedFiles.length} tracked files checked).`);
