import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { listPublicPackages } from './list-packages.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

export function classify(paths) {
  if (!Array.isArray(paths) || !paths.length) return 'full';
  let roots;
  for (const path of paths) {
    if (typeof path !== 'string' || /[\\\r\n]|(?:^|\/)\.{0,2}(?:\/|$)/.test(path)) return 'full';
    if (path.endsWith('.md') || /^\.github\/(workflows\/[^/]+|dependabot)\.ya?ml$/.test(path)) continue;
    if (!/^(packages|layers)\/[^/]+\/[^/]+\//.test(path) || path.startsWith('packages/tooling/')) return 'full';
    try {
      roots ??= new Set(listPublicPackages(root).map(({ directory }) => relative(root, directory)));
    } catch {
      return 'full';
    }
    if (!roots.has(path.split('/').slice(0, 3).join('/'))) return 'full';
  }
  return roots ? 'affected' : 'light';
}

// Approximate seconds between serial Nx test completions in Actions run 52871572788.
const seconds = {
  '@agimon-ai/po-agent': 7,
  '@agimon-ai/po-antigravity-bridge': 25,
  '@agimon-ai/po-approval': 36,
  '@agimon-ai/po-artifact': 17,
  '@agimon-ai/po-audit-trail': 18,
  '@agimon-ai/po-auth-server': 12,
  '@agimon-ai/po-author': 31,
  '@agimon-ai/po-autocompact': 16,
  '@agimon-ai/po-autostop': 6,
  '@agimon-ai/po-backdrop-bamboo': 1,
  '@agimon-ai/po-blocker': 11,
  '@agimon-ai/po-browse': 32,
  '@agimon-ai/po-browse-tool': 104,
  '@agimon-ai/po-build': 134,
  '@agimon-ai/po-builtin-tools': 10,
  '@agimon-ai/po-cache': 5,
  '@agimon-ai/po-calendar': 36,
  '@agimon-ai/po-claude-bridge': 13,
  '@agimon-ai/po-cloudflare-kit': 7,
  '@agimon-ai/po-codemode': 26,
  '@agimon-ai/po-computer-use': 29,
  '@agimon-ai/po-config': 28,
  '@agimon-ai/po-contract': 4,
  '@agimon-ai/po-core': 122,
  '@agimon-ai/po-db': 9,
  '@agimon-ai/po-db-postgres': 18,
  '@agimon-ai/po-db-sqlite': 4,
  '@agimon-ai/po-deploy': 5,
  '@agimon-ai/po-di': 3,
  '@agimon-ai/po-domain': 15,
  '@agimon-ai/po-edit': 8,
  '@agimon-ai/po-environment': 18,
  '@agimon-ai/po-federation': 7,
  '@agimon-ai/po-file-edit': 24,
  '@agimon-ai/po-gateway': 5,
  '@agimon-ai/po-git': 40,
  '@agimon-ai/po-goal': 11,
  '@agimon-ai/po-grep': 11,
  '@agimon-ai/po-help': 46,
  '@agimon-ai/po-host-node': 16,
  '@agimon-ai/po-identity': 3,
  '@agimon-ai/po-image-gen': 9,
  '@agimon-ai/po-infinite-canvas': 14,
  '@agimon-ai/po-intelligence': 36,
  '@agimon-ai/po-ios': 41,
  '@agimon-ai/po-lang': 7,
  '@agimon-ai/po-lang-vi': 2,
  '@agimon-ai/po-lang-zh': 2,
  '@agimon-ai/po-lint': 22,
  '@agimon-ai/po-log': 27,
  '@agimon-ai/po-logsink': 28,
  '@agimon-ai/po-mcp': 39,
  '@agimon-ai/po-mcp-proxy': 19,
  '@agimon-ai/po-mesh': 6,
  '@agimon-ai/po-mode': 5,
  '@agimon-ai/po-model-guidance': 2,
  '@agimon-ai/po-native': 47,
  '@agimon-ai/po-native-components': 6,
  '@agimon-ai/po-native-dashboard': 6,
  '@agimon-ai/po-network': 25,
  '@agimon-ai/po-notification': 6,
  '@agimon-ai/po-persist': 5,
  '@agimon-ai/po-pi-extension': 14,
  '@agimon-ai/po-plan': 22,
  '@agimon-ai/po-preset': 9,
  '@agimon-ai/po-profile': 35,
  '@agimon-ai/po-prompt': 9,
  '@agimon-ai/po-read': 11,
  '@agimon-ai/po-registry': 9,
  '@agimon-ai/po-registry-client': 3,
  '@agimon-ai/po-remote': 25,
  '@agimon-ai/po-review': 13,
  '@agimon-ai/po-routine': 3,
  '@agimon-ai/po-runner': 67,
  '@agimon-ai/po-runtime-bundle': 5,
  '@agimon-ai/po-sandbox': 15,
  '@agimon-ai/po-scaffold': 13,
  '@agimon-ai/po-session': 7,
  '@agimon-ai/po-session-mcp': 12,
  '@agimon-ai/po-skill': 19,
  '@agimon-ai/po-space': 23,
  '@agimon-ai/po-spreadsheet': 12,
  '@agimon-ai/po-style-system': 28,
  '@agimon-ai/po-style-system-tooling': 14,
  '@agimon-ai/po-task': 34,
  '@agimon-ai/po-team': 68,
  '@agimon-ai/po-template-3d': 17,
  '@agimon-ai/po-template-advanced': 8,
  '@agimon-ai/po-template-desktop': 7,
  '@agimon-ai/po-template-elegant': 8,
  '@agimon-ai/po-transport': 3,
  '@agimon-ai/po-ui': 4,
  '@agimon-ai/po-user-feedback': 61,
  '@agimon-ai/po-vault': 23,
  '@agimon-ai/po-video-editor': 9,
  '@agimon-ai/po-voice': 252,
  '@agimon-ai/po-wake': 24,
  '@agimon-ai/po-web-components': 19,
  '@agimon-ai/po-web-dashboard': 138,
  '@agimon-ai/po-web-search': 5,
  '@agimon-ai/po-workflow': 115,
  '@agimon-ai/vibe-lint-plugin-po-cli': 1,
  '@agimon-ai/vibe-lint-plugin-po-core': 1,
  '@agimon-ai/vibe-lint-plugin-po-extension': 23,
  '@agimon-ai/vibe-lint-plugin-po-web': 3,
};

export function shards(projects) {
  const pending = new Set(projects);
  const result = [];
  for (const name of ['web', 'cli', 'cloudflare']) {
    const project = '@agimon-ai/po-' + name;
    if (!pending.delete(project)) continue;
    for (const shard of name === 'cloudflare' ? ['cloudflare-1', 'cloudflare-2'] : [name]) {
      result.push({ name: shard, projects: project });
    }
  }

  // Assign the longest remaining suite to the least loaded shard first.
  const bins = Array.from({ length: Math.min(pending.size, 10 - result.length) }, () => ({ load: 0, names: [] }));
  const weight = (project) => seconds[project] ?? 15;
  for (const project of [...pending].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const bin = bins.reduce((a, b) => (a.load <= b.load ? a : b));
    bin.names.push(project);
    bin.load += weight(project);
  }
  return result.concat(bins.map(({ names }, index) => ({ name: String(index), projects: names.join(',') })));
}
