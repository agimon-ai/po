import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';

// Keep diagnostic output to locations, never the matching source text.
const privateNames =
  /po[-]internal|agi[r]epo|will[U]nsendbox|@agimon[-]internal\/|po\.agimon\.win|vuong@agimon\.ai|vuongngo\.pd|vuong(?:ngo)?s?[-]MacBook|Vuong at Agi[f]low|\/Users\/vuong(?:ngo)?\b/i;
const staleAppPath = /(?<!internal\/)\bapps\/(cloud|desktop)(?:\/|\b)/i;
const privatePackage = /\bpo-(?:cloud-app|desktop-app|native-app|cloud-(?:auth|billing|notification|web))\b/;

// These tests validate workspace boundaries or compare optional host implementations.
const workspaceChecks = new Map([
  ['packages/cli/po-cloudflare/tests/sqlNamedColumns.test.ts', /^  'internal\/apps\/cloud(?:\/packages\/\*)?',$/u],
  [
    'packages/modes/po-computer-use/tests/unit/liveTargets.test.ts',
    /internal\/apps\/desktop\/src\/adapters\/macos\/liveDesktopSession\.ts/u,
  ],
  [
    'packages/tooling/vibe-lint-plugin-po-extension/tests/census/errorCensus.test.ts',
    /^      'internal\/apps\/cloud\//u,
  ],
  ['packages/tooling/vibe-lint-plugin-po-extension/tests/rules/edgePortable.test.ts', /'internal\/apps\/desktop'/u],
]);

const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ':!internal'],
  {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  },
);
for (const file of files.split('\0')) {
  if (!file) continue;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) continue;
  const bytes = stat.isSymbolicLink() ? readlinkSync(file, 'buffer') : readFileSync(file);
  if (privateNames.test(file) || staleAppPath.test(file)) {
    console.error('Private path:', file);
    process.exitCode = 1;
  }
  if (bytes.includes(0)) continue;
  // Workspace metadata and wire IDs may name private apps. Public packages must not depend on them.
  const manifest = /(^|\/)package\.json$/.test(file);
  const publicCode = /(?:^|\/)(?:src|tests)\//u.test(file);
  const lines = bytes.toString().split('\n');
  let internalImporter = false;
  const index = lines.findIndex((line) => {
    // Only the private workspace importers in the shared lockfile may link these packages.
    if (file === 'pnpm-lock.yaml') {
      if (/^(?:\S|  \S)/u.test(line)) internalImporter = /^  internal\//u.test(line);
      if (internalImporter && /^      '@agimon[-]internal\/[\w-]+':$/u.test(line)) return false;
    }
    if (
      file === 'scripts/audit-workspace.mjs' &&
      /^\s*if \((?:name|specifier)\.startsWith\('@agimon[-]internal\/'\)\) \{$/u.test(line)
    )
      return false;
    // Preserve the existing wire header and the tarball scanner's denylist definition.
    if (file === 'scripts/release-candidate.mjs' && line.trimStart().startsWith("['private repository', /"))
      return false;
    return (
      privateNames.test(line.replace(/\bx-po[-]internal-agent-binding\b/gi, '')) ||
      staleAppPath.test(line) ||
      (publicCode && /\binternal[\\/]apps[\\/]/i.test(line) && !workspaceChecks.get(file)?.test(line)) ||
      (file !== '.syncpackrc.json' && /\bpo-native[-]app\b/i.test(line)) ||
      ((manifest || /\b(?:from|import|require)\b/.test(line)) && privatePackage.test(line))
    );
  });
  if (index !== -1) {
    console.error('Private reference:', file + ':' + (index + 1));
    process.exitCode = 1;
  }
}
