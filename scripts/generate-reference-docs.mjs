#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

// Build output is gitignored. Counting it would make the docs depend on whether a build ran.
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'generated']);

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory() && (entry.name.startsWith('.') || SKIPPED_DIRECTORIES.has(entry.name))) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function collectWorkspacePackages(root) {
  const roots = ['packages', 'layers'];
  const pkgs = [];
  for (const top of roots) {
    const topDir = path.join(root, top);
    if (!fs.existsSync(topDir)) continue;
    const groups = fs.readdirSync(topDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const group of groups) {
      if (!group.isDirectory()) continue;
      const groupDir = path.join(topDir, group.name);
      const members = fs.readdirSync(groupDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const member of members) {
        if (!member.isDirectory()) continue;
        const pkgDir = path.join(groupDir, member.name);
        const pkgJsonPath = path.join(pkgDir, 'package.json');
        if (!fs.existsSync(pkgJsonPath)) continue;
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        if (pkg.private === true) continue;
        pkgs.push({
          name: pkg.name ?? member.name,
          dir: rel(root, pkgDir),
          tier: top + '/' + group.name,
          license: pkg.license ?? 'UNSPECIFIED',
          description: (pkg.description ?? '').replace(/\s+/g, ' ').trim(),
        });
      }
    }
  }
  return pkgs.sort((a, b) => a.name.localeCompare(b.name));
}

function parseParityExclusions(root) {
  const parityPath = path.join(root, 'packages/cli/po-cloudflare/src/composition/parityPolicy.ts');
  if (!fs.existsSync(parityPath)) return { exists: false, exclusions: [] };
  const text = fs.readFileSync(parityPath, 'utf8');
  const matches = new Set();
  for (const m of text.matchAll(/['"](@agimon-ai\/[a-z0-9-]+|po-[a-z0-9-]+)['"]/g)) {
    matches.add(m[1]);
  }
  return {
    exists: true,
    path: 'packages/cli/po-cloudflare/src/composition/parityPolicy.ts',
    exclusions: [...matches].sort((a, b) => a.localeCompare(b)),
  };
}

function renderPackagesMd(pkgs) {
  const lines = [
    '# Reference: Workspace Packages',
    '',
    'Generated deterministically from non-private workspace `package.json` manifests. Do not edit by hand; run `node scripts/generate-reference-docs.mjs`.',
    '',
    `Total non-private packages and layers: **${pkgs.length}**`,
    '',
    '| Package | Tier | Path | License |',
    '| --- | --- | --- | --- |',
  ];
  for (const p of pkgs) {
    lines.push('| `' + p.name + '` | `' + p.tier + '` | `' + p.dir + '` | `' + p.license + '` |');
  }
  lines.push('');
  return lines.join('\n');
}

function renderCapabilitiesMd(root, parity) {
  const skillFiles = [
    ...walkFiles(path.join(root, 'packages'), (_f, name) => name === 'SKILL.md'),
    ...walkFiles(path.join(root, 'layers'), (_f, name) => name === 'SKILL.md'),
  ]
    .map((f) => rel(root, f))
    .sort((a, b) => a.localeCompare(b));

  const lines = [
    '# Reference: Capabilities and Skills',
    '',
    'Generated deterministically from workspace `SKILL.md` declarations and Cloudflare `parityPolicy.ts`. Do not edit by hand.',
    '',
    '- Declared `SKILL.md` guides: **' + skillFiles.length + '**',
    '- Cloudflare `parityPolicy.ts` referenced packages: **' + parity.exclusions.length + '**',
    '',
    '## Cloudflare parityPolicy.ts referenced packages',
    '',
  ];
  if (parity.exclusions.length === 0) {
    lines.push('_None found._');
  } else {
    for (const ex of parity.exclusions) {
      lines.push('- `' + ex + '`');
    }
  }
  lines.push('', '## Declared SKILL.md catalog', '');
  for (const sf of skillFiles) {
    lines.push('- `' + sf + '`');
  }
  lines.push('');
  return lines.join('\n');
}

function renderPlatformsMd(root, parity) {
  const edgeFiles = [
    ...walkFiles(path.join(root, 'packages'), (_f, name) => name.endsWith('.edge.ts')),
    ...walkFiles(path.join(root, 'layers'), (_f, name) => name.endsWith('.edge.ts')),
  ]
    .map((f) => rel(root, f))
    .sort((a, b) => a.localeCompare(b));

  const nativeFiles = [
    ...walkFiles(path.join(root, 'packages'), (_f, name) => name.includes('.native.')),
    ...walkFiles(path.join(root, 'layers'), (_f, name) => name.includes('.native.')),
  ]
    .map((f) => rel(root, f))
    .sort((a, b) => a.localeCompare(b));

  const lines = [
    '# Reference: Platform Parity Inventory',
    '',
    'Generated deterministically from `parityPolicy.ts`, `*.edge.ts` modules, and `*.native.*` modules. Do not edit by hand.',
    '',
    '| Metric | Count |',
    '| --- | --- |',
    '| Edge runtime modules (`*.edge.ts`) | ' + edgeFiles.length + ' |',
    '| Native mobile modules (`*.native.*`) | ' + nativeFiles.length + ' |',
    '| Cloudflare `parityPolicy.ts` package entries | ' + parity.exclusions.length + ' |',
    '',
    '## Source of truth',
    '',
    '- Parity policy: `' + (parity.path ?? 'packages/cli/po-cloudflare/src/composition/parityPolicy.ts') + '`',
    '- Platform boundaries guide: [docs/platforms.md](../platforms.md)',
    '',
  ];
  return lines.join('\n');
}

function renderPersistenceMd(root) {
  const lockFiles = [
    ...walkFiles(path.join(root, 'packages'), (f) => f.endsWith(path.join('drizzle', 'migrations.lock.json'))),
    ...walkFiles(path.join(root, 'layers'), (f) => f.endsWith(path.join('drizzle', 'migrations.lock.json'))),
  ].sort((a, b) => rel(root, a).localeCompare(rel(root, b)));

  const lines = [
    '# Reference: Persistence and Migration Ownership',
    '',
    'Generated deterministically from `drizzle/migrations.lock.json` manifests checked by `pnpm db:check`. Do not edit by hand.',
    '',
    'Declare Drizzle schemas in host `src/extensions/(backend)/model/*.server.ts` entries. Package builds generate SQL and snapshots for SQLite and PostgreSQL. Review and commit `drizzle/` together with schema changes. Never edit shipped revisions.',
    '',
    `Total migration lock owners: **${lockFiles.length}**`,
    '',
    '| Owner Package | Lock Path | Dialects |',
    '| --- | --- | --- |',
  ];

  for (const lf of lockFiles) {
    const { ownerPackage: owner, revisions } = JSON.parse(fs.readFileSync(lf, 'utf8'));
    const dialects = Object.keys(revisions).sort().join(', ');
    lines.push('| `' + owner + '` | `' + rel(root, lf) + '` | `' + dialects + '` |');
  }
  lines.push('');
  return lines.join('\n');
}

function renderConformanceMd(root) {
  const testFiles = [
    ...walkFiles(path.join(root, 'packages'), (f, name) => /\.(test|spec)\.(ts|tsx|mjs|js)$/.test(name)),
    ...walkFiles(path.join(root, 'layers'), (f, name) => /\.(test|spec)\.(ts|tsx|mjs|js)$/.test(name)),
  ]
    .map((f) => rel(root, f))
    .sort((a, b) => a.localeCompare(b));

  const conformance = testFiles.filter((f) => /conformance|contract|stdlib|soak|replay/i.test(f));

  const lines = [
    '# Reference: Conformance, Contract, and Soak Test Inventory',
    '',
    'Generated deterministically from workspace test files. Do not edit by hand.',
    '',
    `- Total workspace test files: **${testFiles.length}**`,
    `- Conformance, contract, stdlib, soak, and replay test files: **${conformance.length}**`,
    '',
    '## Conformance and boundary test files',
    '',
  ];
  for (const tf of conformance) {
    lines.push('- `' + tf + '`');
  }
  lines.push('');
  return lines.join('\n');
}

export function buildReferenceDocs(root = DEFAULT_ROOT) {
  const pkgs = collectWorkspacePackages(root);
  const parity = parseParityExclusions(root);
  return {
    'docs/reference/packages.md': renderPackagesMd(pkgs),
    'docs/reference/capabilities.md': renderCapabilitiesMd(root, parity),
    'docs/reference/platforms.md': renderPlatformsMd(root, parity),
    'docs/reference/persistence.md': renderPersistenceMd(root),
    'docs/reference/conformance.md': renderConformanceMd(root),
  };
}

export function writeReferenceDocs(root = DEFAULT_ROOT) {
  const docs = buildReferenceDocs(root);
  for (const [relPath, content] of Object.entries(docs)) {
    const absPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return Object.keys(docs);
}

export function checkReferenceDocs(root = DEFAULT_ROOT) {
  const docs = buildReferenceDocs(root);
  const drifted = [];
  for (const [relPath, expected] of Object.entries(docs)) {
    const absPath = path.join(root, relPath);
    if (!fs.existsSync(absPath)) {
      drifted.push({ path: relPath, reason: 'missing' });
      continue;
    }
    const actual = fs.readFileSync(absPath, 'utf8');
    if (actual !== expected) {
      drifted.push({ path: relPath, reason: 'drift' });
    }
  }
  return { ok: drifted.length === 0, drifted };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const isCheck = process.argv.includes('--check');
  if (isCheck) {
    const result = checkReferenceDocs(DEFAULT_ROOT);
    if (!result.ok) {
      console.error('Reference docs are out of date:');
      for (const item of result.drifted) {
        console.error(`  - ${item.path} (${item.reason})`);
      }
      process.exit(1);
    }
    console.log('generate-reference-docs: --check passed (5 reference docs up to date).');
  } else {
    const written = writeReferenceDocs(DEFAULT_ROOT);
    console.log(`generate-reference-docs: wrote ${written.length} files.`);
  }
}
