import path from 'node:path';

export const REPOSITORY_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../../../');

// Pack transitive tooling without applying the published native-extension contract.
export const PACKED_TOOLING_PACKAGES = [
  { name: '@agimon-ai/po-browse-tool', relativeDirectory: 'packages/tooling/browse-tool' },
  { name: '@agimon-ai/po-build', relativeDirectory: 'packages/core/po-build' },
  { name: '@agimon-ai/po-logsink', relativeDirectory: 'packages/tooling/po-logsink' },
  { name: '@agimon-ai/po-sparo', relativeDirectory: 'packages/utils/po-sparo' },
  { name: '@agimon-ai/po-style-system-tooling', relativeDirectory: 'packages/tooling/style-system' },
  {
    name: '@agimon-ai/vibe-lint-plugin-po-extension',
    relativeDirectory: 'packages/tooling/vibe-lint-plugin-po-extension',
  },
] as const;

export type PackageLayer =
  | 'core'
  | 'clients'
  | 'foundations'
  | 'default'
  | 'modes'
  | 'utils'
  | 'layer'
  | 'team'
  | 'task'
  | 'ask-user';

export interface PackageMatrixEntry {
  readonly name: string;
  readonly relativeDirectory: string;
  readonly layer: PackageLayer;
  readonly contributions: readonly (
    | { readonly field: 'poServer' | 'poWeb'; readonly subpath: string; readonly scopes: readonly string[] }
    | { readonly field: 'poMcp'; readonly scopes: readonly string[] }
  )[];
  readonly removedExports: readonly string[];
  readonly resources: readonly string[];
}

export interface RunnerNativeTarget {
  readonly platform: string;
  readonly architecture: string;
  readonly packageName: string;
}

const OWNED_PACKAGE_DIRECTORIES: Readonly<Record<string, string>> = {
  '@agimon-ai/po-cli': 'packages/cli/po-cli',
  '@agimon-ai/po-approval': 'packages/foundations/po-approval',
  '@agimon-ai/po-artifact': 'packages/foundations/po-artifact',
  '@agimon-ai/po-autocompact': 'packages/foundations/po-autocompact',
  '@agimon-ai/po-autostop': 'packages/foundations/po-autostop',
  '@agimon-ai/po-audit-trail': 'packages/foundations/po-audit-trail',
  '@agimon-ai/po-author': 'packages/foundations/po-author',
  '@agimon-ai/po-infinite-canvas': 'packages/foundations/po-infinite-canvas',
  '@agimon-ai/po-lang': 'packages/foundations/po-lang',
  '@agimon-ai/po-cache': 'packages/foundations/po-cache',
  '@agimon-ai/po-style-system': 'layers/dev/po-style-system',
  '@agimon-ai/po-computer-use': 'packages/modes/po-computer-use',
  '@agimon-ai/po-config': 'packages/foundations/po-config',
  '@agimon-ai/po-db': 'packages/foundations/po-db',
  '@agimon-ai/po-db-postgres': 'packages/hosts/po-db-postgres',
  '@agimon-ai/po-db-sqlite': 'packages/hosts/po-db-sqlite',
  '@agimon-ai/po-vault': 'packages/foundations/po-vault',
  '@agimon-ai/po-environment': 'packages/foundations/po-environment',
  '@agimon-ai/po-domain': 'packages/foundations/po-domain',
  '@agimon-ai/po-edit': 'packages/default/po-edit',
  '@agimon-ai/po-git': 'layers/dev/po-git',
  '@agimon-ai/po-core': 'packages/core/po-core',
  '@agimon-ai/po-di': 'packages/core/po-di',
  '@agimon-ai/po-agent': 'packages/core/po-agent',
  '@agimon-ai/po-persist': 'packages/core/po-persist',
  '@agimon-ai/po-provider': 'packages/core/po-provider',
  '@agimon-ai/po-reconcile': 'packages/core/po-reconcile',
  '@agimon-ai/po-transport': 'packages/core/po-transport',
  '@agimon-ai/po-contract': 'packages/core/po-contract',
  '@agimon-ai/po-host-node': 'packages/hosts/po-host-node',
  '@agimon-ai/po-codemode': 'packages/foundations/po-codemode',
  '@agimon-ai/po-mode': 'packages/foundations/po-mode',
  '@agimon-ai/po-file-edit': 'packages/default/po-file-edit',
  '@agimon-ai/po-goal': 'packages/modes/po-goal',
  '@agimon-ai/po-grep': 'packages/default/po-grep',
  '@agimon-ai/po-hashline': 'packages/utils/po-hashline',
  '@agimon-ai/po-identity': 'packages/clients/po-identity',
  '@agimon-ai/po-gateway': 'layers/platform/po-gateway',
  '@agimon-ai/po-registry': 'packages/foundations/po-registry',
  '@agimon-ai/po-registry-client': 'packages/utils/po-registry-client',
  '@agimon-ai/po-auth-server': 'layers/platform/po-auth-server',
  '@agimon-ai/po-help': 'packages/modes/po-help',
  '@agimon-ai/po-log': 'packages/default/po-log',
  '@agimon-ai/po-model-guidance': 'layers/platform/po-model-guidance',
  '@agimon-ai/po-ios': 'layers/dev/po-ios',
  '@agimon-ai/po-calendar': 'layers/automation/po-calendar',
  '@agimon-ai/po-blocker': 'packages/foundations/po-blocker',
  '@agimon-ai/po-home': 'packages/foundations/po-home',
  '@agimon-ai/po-intelligence': 'packages/foundations/po-intelligence',
  '@agimon-ai/po-wake': 'packages/foundations/po-wake',
  '@agimon-ai/po-preset': 'packages/foundations/po-preset',
  '@agimon-ai/po-mcp': 'packages/default/po-mcp',
  '@agimon-ai/po-mcp-proxy': 'packages/utils/po-mcp-proxy',
  '@agimon-ai/po-notification': 'packages/foundations/po-notification',
  '@agimon-ai/po-native-components': 'packages/core/po-native-components',
  '@agimon-ai/po-mesh': 'packages/core/po-mesh',
  '@agimon-ai/po-network': 'packages/foundations/po-network',
  '@agimon-ai/po-plan': 'packages/modes/po-plan',
  '@agimon-ai/po-profile': 'packages/foundations/po-profile',
  '@agimon-ai/po-prompt': 'packages/default/po-prompt',
  '@agimon-ai/po-read': 'packages/default/po-read',
  '@agimon-ai/po-runner': 'packages/default/po-runner',
  '@agimon-ai/po-sandbox': 'layers/dev/po-sandbox',
  '@agimon-ai/po-scaffold': 'packages/foundations/po-scaffold',
  '@agimon-ai/po-runner-rmux-darwin-arm64': 'packages/utils/po-runner-rmux-darwin-arm64',
  '@agimon-ai/po-runner-rmux-darwin-x64': 'packages/utils/po-runner-rmux-darwin-x64',
  '@agimon-ai/po-runner-rmux-linux-arm64': 'packages/utils/po-runner-rmux-linux-arm64',
  '@agimon-ai/po-runner-rmux-linux-x64': 'packages/utils/po-runner-rmux-linux-x64',
  '@agimon-ai/po-runner-rtk-darwin-arm64': 'packages/utils/po-runner-rtk-darwin-arm64',
  '@agimon-ai/po-runner-rtk-darwin-x64': 'packages/utils/po-runner-rtk-darwin-x64',
  '@agimon-ai/po-runner-rtk-linux-arm64': 'packages/utils/po-runner-rtk-linux-arm64',
  '@agimon-ai/po-runner-rtk-linux-x64': 'packages/utils/po-runner-rtk-linux-x64',
  '@agimon-ai/po-session': 'packages/core/po-session',
  '@agimon-ai/po-session-mcp': 'packages/foundations/po-session-mcp',
  '@agimon-ai/po-federation': 'packages/foundations/po-federation',
  '@agimon-ai/po-remote': 'packages/foundations/po-remote',
  '@agimon-ai/po-pi-extension': 'packages/foundations/po-pi-extension',
  '@agimon-ai/po-skill': 'packages/foundations/po-skill',
  '@agimon-ai/po-space': 'packages/default/po-space',
  '@agimon-ai/po-routine': 'layers/agent/po-routine',
  '@agimon-ai/po-task': 'layers/agent/po-task',
  '@agimon-ai/po-team': 'layers/agent/po-team',
  '@agimon-ai/po-template-3d': 'layers/ui/po-template-3d',
  '@agimon-ai/po-template-advanced': 'layers/ui/po-template-advanced',
  '@agimon-ai/po-template-desktop': 'layers/ui/po-template-desktop',
  '@agimon-ai/po-template-elegant': 'layers/ui/po-template-elegant',
  '@agimon-ai/po-ui': 'packages/foundations/po-ui',
  '@agimon-ai/po-builtin-tools': 'packages/foundations/po-builtin-tools',
  '@agimon-ai/po-user-feedback': 'layers/agent/po-user-feedback',
  '@agimon-ai/po-lint': 'layers/dev/po-lint',
  '@agimon-ai/po-review': 'packages/foundations/po-review',
  '@agimon-ai/po-voice': 'packages/modes/po-voice',
  '@agimon-ai/po-web-components': 'packages/core/po-web-components',
  '@agimon-ai/po-web-dashboard': 'packages/core/po-web-dashboard',
  '@agimon-ai/po-theme': 'packages/core/po-theme',
  '@agimon-ai/po-web-security': 'packages/core/po-web-security',
  '@agimon-ai/po-workflow': 'layers/automation/po-workflow',
};

const PACKAGE_RESOURCES: Readonly<Record<string, readonly string[]>> = {
  '@agimon-ai/po-network': ['./llms.txt', './README.md', './src/prompts/codemode-how-to-session/SKILL.md'],
  '@agimon-ai/po-template-3d': ['./llms.txt', './README.md'],
  '@agimon-ai/po-template-advanced': ['./llms.txt', './README.md'],
  '@agimon-ai/po-template-desktop': ['./llms.txt', './README.md'],
  '@agimon-ai/po-template-elegant': ['./llms.txt', './README.md'],
  '@agimon-ai/po-cli': [
    './llms.txt',
    './README.md',
    './src/prompts/po-author-extension/SKILL.md',
    './src/prompts/po-author-extension/references/extension-contract.md',
  ],
  '@agimon-ai/po-audit-trail': ['./src/prompts/codemode-how-to-audit-trail/SKILL.md'],
  '@agimon-ai/po-author': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-author/SKILL.md',
    './src/prompts/codemode-how-to-author-text/SKILL.md',
    './src/prompts/codemode-how-to-author-markdown/SKILL.md',
    './src/prompts/codemode-how-to-author-html/SKILL.md',
    './src/prompts/codemode-how-to-author-slides/SKILL.md',
    './src/prompts/codemode-how-to-author-csv/SKILL.md',
    './src/prompts/codemode-how-to-author-xlsx/SKILL.md',
    './src/prompts/codemode-how-to-author-pptx/SKILL.md',
    './src/prompts/codemode-how-to-author-image/SKILL.md',
    './src/prompts/codemode-how-to-author-story-preview/SKILL.md',
    './src/prompts/help-how-to-author/SKILL.md',
  ],
  '@agimon-ai/po-infinite-canvas': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-infinite-canvas/SKILL.md',
    './src/prompts/help-how-to-infinite-canvas/SKILL.md',
  ],
  '@agimon-ai/po-lang': ['./llms.txt', './README.md', './src/prompts/help-how-to-lang/SKILL.md'],
  '@agimon-ai/po-codemode': [
    './llms.txt',
    './README.md',
    './src/prompts/how-to-codemode/SKILL.md',
    './src/prompts/codemode-how-to-llm/SKILL.md',
    './src/prompts/codemode-how-to-shell/SKILL.md',
  ],
  '@agimon-ai/po-cache': ['./llms.txt', './README.md', './src/prompts/po-use-cache/SKILL.md'],
  '@agimon-ai/po-style-system': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-style-system/SKILL.md',
    './src/prompts/help-how-to-style-system/SKILL.md',
  ],
  '@agimon-ai/po-computer-use': ['./llms.txt', './README.md', './src/prompts/codemode-how-to-computer-use/SKILL.md'],
  '@agimon-ai/po-config': [
    './llms.txt',
    './README.md',
    './src/prompts/help-how-to-config/SKILL.md',
    './src/prompts/help-how-to-config/agents/openai.yaml',
    './src/prompts/help-how-to-config/references/config-contract.md',
  ],
  '@agimon-ai/po-db': ['./llms.txt', './README.md'],
  '@agimon-ai/po-vault': ['./llms.txt', './README.md', './src/prompts/help-how-to-vault/SKILL.md'],
  '@agimon-ai/po-environment': ['./llms.txt', './src/prompts/help-how-to-environment/SKILL.md'],
  '@agimon-ai/po-domain': [
    './llms.txt',
    './README.md',
    './src/prompts/help-how-to-domain/SKILL.md',
    './src/prompts/help-how-to-domain/references/domains-contract.md',
  ],
  '@agimon-ai/po-git': ['./llms.txt', './README.md', './src/prompts/codemode-how-to-git/SKILL.md'],
  '@agimon-ai/po-goal': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-goal/SKILL.md',
    './src/prompts/codemode-how-to-goal-admin/SKILL.md',
    './src/prompts/help-how-to-goal/SKILL.md',
  ],
  '@agimon-ai/po-help': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-brain/SKILL.md',
    './src/prompts/help-how-to-help/SKILL.md',
    './src/prompts/help-how-to-chatgpt-instructions/SKILL.md',
    './src/prompts/help-how-to-native-extension/SKILL.md',
    './src/prompts/help-how-to-codemode-plugin/SKILL.md',
  ],
  '@agimon-ai/po-calendar': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-calendar/SKILL.md',
    './src/prompts/help-how-to-calendar/SKILL.md',
  ],
  '@agimon-ai/po-autocompact': ['./llms.txt', './README.md', './src/prompts/help-how-to-autocompact/SKILL.md'],
  '@agimon-ai/po-notification': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-notification-settings/SKILL.md',
    './src/prompts/help-how-to-notification/SKILL.md',
  ],
  '@agimon-ai/po-blocker': ['./llms.txt', './README.md', './src/prompts/codemode-how-to-blocker/SKILL.md'],
  '@agimon-ai/po-home': ['./llms.txt', './README.md', './src/prompts/codemode-how-to-home-tabs/SKILL.md'],
  '@agimon-ai/po-intelligence': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-intelligence/SKILL.md',
    './src/prompts/codemode-how-to-intelligence-doctor/SKILL.md',
  ],
  '@agimon-ai/po-wake': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-wake/SKILL.md',
    './src/prompts/codemode-how-to-wake-admin/SKILL.md',
    './src/prompts/help-how-to-wake/SKILL.md',
  ],
  '@agimon-ai/po-preset': [
    './llms.txt',
    './README.md',
    './src/prompts/help-how-to-preset/SKILL.md',
    './src/prompts/help-how-to-preset/references/presets-contract.md',
  ],
  '@agimon-ai/po-mcp': ['./llms.txt', './README.md', './src/prompts/help-how-to-mcp/SKILL.md'],
  '@agimon-ai/po-model-guidance': ['./llms.txt', './README.md', './src/prompts/help-how-to-model-guidance/SKILL.md'],
  '@agimon-ai/po-plan': ['./llms.txt', './README.md', './src/prompts/po-use-plan/SKILL.md'],
  '@agimon-ai/po-profile': [
    './llms.txt',
    './README.md',
    './src/prompts/help-how-to-profile/SKILL.md',
    './src/prompts/help-how-to-profile/references/profiles-contract.md',
  ],
  '@agimon-ai/po-prompt': ['./llms.txt', './README.md', './src/prompts/help-how-to-prompt/SKILL.md'],
  '@agimon-ai/po-runner': [
    './llms.txt',
    './README.md',
    './skills/po-runner/SKILL.md',
    './src/prompts/help-how-to-runner/SKILL.md',
  ],
  '@agimon-ai/po-sandbox': ['./llms.txt', './README.md', './src/prompts/help-how-to-sandbox/SKILL.md'],
  '@agimon-ai/po-scaffold': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-scaffold/SKILL.md',
    './src/prompts/codemode-how-to-scaffold-author/SKILL.md',
    './templates/po-extension/scaffold.yaml',
  ],
  '@agimon-ai/po-space': ['./llms.txt', './README.md'],
  '@agimon-ai/po-skill': [
    './llms.txt',
    './README.md',
    './src/prompts/help-how-to-author-skill/SKILL.md',
    './src/prompts/help-how-to-skill/SKILL.md',
  ],
  '@agimon-ai/po-native-components': ['./llms.txt', './README.md'],
  '@agimon-ai/po-ui': ['./themes/po-dark.json'],
  '@agimon-ai/po-user-feedback': ['./llms.txt', './README.md', './src/prompts/help-how-to-user-feedback/SKILL.md'],
  '@agimon-ai/po-lint': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-lint/SKILL.md',
    './src/prompts/help-how-to-lint/SKILL.md',
  ],
  '@agimon-ai/po-review': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-review/SKILL.md',
    './src/prompts/help-how-to-review/SKILL.md',
  ],
  '@agimon-ai/po-voice': [
    './llms.txt',
    './README.md',
    './src/prompts/help-how-to-voice/SKILL.md',
    './src/prompts/po-use-voice/SKILL.md',
  ],
  '@agimon-ai/po-web-security': ['./llms.txt', './README.md'],
  '@agimon-ai/po-workflow': [
    './llms.txt',
    './README.md',
    './src/prompts/codemode-how-to-workflow/SKILL.md',
    './src/prompts/help-how-to-workflow/SKILL.md',
  ],
};

export const OWNED_PACKAGE_NAMES = Object.keys(OWNED_PACKAGE_DIRECTORIES) as readonly string[];
const NATIVE_CONTRIBUTIONS: Readonly<Record<string, PackageMatrixEntry['contributions']>> = {
  '@agimon-ai/po-cli': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-artifact': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['session'] },
  ],
  '@agimon-ai/po-autocompact': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-autostop': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-audit-trail': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-author': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-infinite-canvas': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-lang': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-cache': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-style-system': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-computer-use': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-config': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-environment': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-domain': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-edit': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-git': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['workspace', 'session'],
    },
  ],
  '@agimon-ai/po-mode': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-codemode': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['session'] },
    { field: 'poMcp', scopes: ['session'] },
  ],
  '@agimon-ai/po-file-edit': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-goal': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-grep': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-help': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
  ],
  '@agimon-ai/po-log': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
  ],
  '@agimon-ai/po-model-guidance': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-calendar': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
  ],
  '@agimon-ai/po-ios': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-home': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host'] },
  ],
  '@agimon-ai/po-blocker': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-intelligence': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-wake': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-gateway': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-registry': [{ field: 'poServer', subpath: './extensions/server', scopes: ['host'] }],
  '@agimon-ai/po-auth-server': [{ field: 'poServer', subpath: './extensions/server', scopes: ['host'] }],
  '@agimon-ai/po-preset': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-mcp': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-db': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-space': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-vault': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-approval': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-notification': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-plan': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-profile': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-prompt': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-read': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-runner': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-sandbox': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-scaffold': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-network': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
  ],
  '@agimon-ai/po-session-mcp': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-federation': [{ field: 'poServer', subpath: './extensions/server', scopes: ['session'] }],
  '@agimon-ai/po-remote': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'session'] },
  ],
  '@agimon-ai/po-pi-extension': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-skill': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['session'] },
    { field: 'poMcp', scopes: ['session'] },
  ],
  '@agimon-ai/po-routine': [{ field: 'poServer', subpath: './extensions/server', scopes: ['session'] }],
  '@agimon-ai/po-task': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['workspace', 'session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-team': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-template-3d': [
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-template-advanced': [
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-template-desktop': [
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-template-elegant': [
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'workspace', 'session'],
    },
  ],
  '@agimon-ai/po-ui': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-builtin-tools': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['session'],
    },
    {
      field: 'poMcp',
      scopes: ['session'],
    },
  ],
  '@agimon-ai/po-user-feedback': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
  ],
  '@agimon-ai/po-lint': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['session'] },
  ],
  '@agimon-ai/po-review': [
    { field: 'poServer', subpath: './extensions/server', scopes: ['host', 'workspace', 'session'] },
    { field: 'poWeb', subpath: './extensions/web', scopes: ['host', 'workspace', 'session'] },
  ],
  '@agimon-ai/po-voice': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['host', 'session'],
    },
  ],
  '@agimon-ai/po-workflow': [
    {
      field: 'poServer',
      subpath: './extensions/server',
      scopes: ['host', 'workspace', 'session'],
    },
    {
      field: 'poWeb',
      subpath: './extensions/web',
      scopes: ['workspace', 'session'],
    },
  ],
};

export const REMOVED_OWN_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  '@agimon-ai/po-cli': [
    './composer',
    './compatibility',
    './compatibilityCommand',
    './compatibilityContext',
    './compatibilityOptions',
    './antigravity',
    './codex',
    './process',
    './extensions/agentModel',
    './extensions/contextCatalog',
    './extensions/effort',
    './extensions/fast',
    './extensions/ollamaProvider',
    './extensions/styleSystem',
    './extensions/terminalChildSession',
  ],
  '@agimon-ai/po-host-node': ['./openSessionRegistry'],
  '@agimon-ai/po-agent': ['./env/node'],
  '@agimon-ai/po-autocompact': ['./extensions/pi'],
  '@agimon-ai/po-autostop': ['./extensions/pi'],
  '@agimon-ai/po-author': ['./extensions/pi'],
  '@agimon-ai/po-cache': ['./extensions/pi'],
  '@agimon-ai/po-style-system': ['./extensions/pi'],
  '@agimon-ai/po-computer-use': ['./extensions/pi'],
  '@agimon-ai/po-config': ['./extensions/pi'],
  '@agimon-ai/po-domain': ['./extensions/pi'],
  '@agimon-ai/po-edit': ['./extensions/pi'],
  '@agimon-ai/po-git': ['./extensions/pi'],
  '@agimon-ai/po-core': [
    './agentModel',
    './chordProtocol',
    './nodePlatform',
    './piExtension',
    './runtimeJson',
    './runtimePiExtension',
    './sessionMcp',
    './sessionMcpHost',
    './sqliteSessionStorage',
    './tokenCount',
    './tokenEstimate',
  ],
  '@agimon-ai/po-mode': ['./extensions/pi'],
  '@agimon-ai/po-file-edit': ['./extensions/pi'],
  '@agimon-ai/po-goal': ['./extensions/pi'],
  '@agimon-ai/po-grep': ['./extensions/pi'],
  '@agimon-ai/po-help': ['./extensions/pi'],
  '@agimon-ai/po-log': ['./extensions/pi', './metricsOverlay'],
  '@agimon-ai/po-model-guidance': ['./extensions/pi'],
  '@agimon-ai/po-preset': ['./extensions/pi'],
  '@agimon-ai/po-mcp': ['./extensions/pi'],
  '@agimon-ai/po-persist': ['./historyOwnership', './sqliteNode'],
  '@agimon-ai/po-notification': ['./extensions/pi'],
  '@agimon-ai/po-plan': ['./extensions/pi', './planMode'],
  '@agimon-ai/po-profile': ['./extensions/persona', './extensions/pi'],
  '@agimon-ai/po-prompt': ['./extensions/pi'],
  '@agimon-ai/po-read': ['./extensions/pi'],
  '@agimon-ai/po-runner': ['./bashRender', './extensions/pi', './runnerFormat', './runnerSpace'],
  '@agimon-ai/po-sandbox': ['./extensions/pi'],
  '@agimon-ai/po-network': [
    './extensions/pi',
    './childProcess',
    './delegation',
    './mcpOutbound',
    './narration',
    './runnerLaunch',
  ],
  '@agimon-ai/po-session': [
    './extensions/pi',
    './extensions/server',
    './extensions/web',
    './extensions/native',
    './apiContracts',
    './locales/vi.json',
    './locales/zh-CN.json',
  ],
  '@agimon-ai/po-skill': ['./extensions/pi'],
  '@agimon-ai/po-task': [
    './commands',
    './extensions/pi',
    './toolTaskTool',
    './tuiFormat',
    './tuiSelectors',
    './tuiTaskOverlay',
    './tuiTaskSpace',
  ],
  '@agimon-ai/po-team': ['./extensions/pi'],
  '@agimon-ai/po-template-3d': ['./extensions/pi'],
  '@agimon-ai/po-template-advanced': ['./extensions/pi'],
  '@agimon-ai/po-template-desktop': ['./extensions/pi'],
  '@agimon-ai/po-template-elegant': ['./extensions/pi'],
  '@agimon-ai/po-ui': [
    './configOverlay',
    './poEditor',
    './poFooter',
    './poHeader',
    './poOverlay',
    './extensions/pi',
    './hashlineRendering',
    './leaderHints',
    './matrixPicker',
    './rendering',
    './toolChrome',
    './toolInventory',
    './toolsOverlay',
    './extensions/web',
    './extensions/native',
  ],
  '@agimon-ai/po-transport': ['./chord', './contracts'],
  '@agimon-ai/po-user-feedback': ['./extensions/pi'],
  '@agimon-ai/po-voice': ['./extensions/pi'],
  '@agimon-ai/po-workflow': ['./extensions/pi'],
};

/**
 * Foundation packages are transitive dependencies of the fixed host core, so a
 * bare `@agimon-ai/po-cli` install is expected to contain them. They are listed
 * by name because the folder no longer tells them apart: packages/utils holds
 * both these and the runner payloads, which must stay out of that install.
 */
export const FOUNDATION_PACKAGE_NAMES: readonly string[] = [
  '@agimon-ai/po-hashline',
  '@agimon-ai/po-mcp-proxy',
  '@agimon-ai/po-registry-client',
];

function packageDirectoryFor(name: string): string {
  const ownedDirectory = OWNED_PACKAGE_DIRECTORIES[name];
  if (!ownedDirectory) throw new Error(`No package directory is registered for ${name}`);
  return ownedDirectory;
}

function packageLayerFor(relativeDirectory: string): PackageLayer {
  if (relativeDirectory.startsWith('packages/core/')) return 'core';
  if (relativeDirectory.startsWith('packages/hosts/')) return 'core';
  if (relativeDirectory.startsWith('packages/cli/')) return 'core';
  if (relativeDirectory.startsWith('packages/clients/')) return 'clients';
  if (relativeDirectory.startsWith('packages/foundations/')) return 'foundations';
  if (relativeDirectory.startsWith('packages/default/')) return 'default';
  if (relativeDirectory.startsWith('packages/modes/')) return 'modes';
  if (relativeDirectory.startsWith('packages/utils/')) return 'utils';
  if (relativeDirectory === 'layers/agent/po-team') return 'team';
  if (relativeDirectory === 'layers/agent/po-task') return 'task';
  if (relativeDirectory === 'layers/agent/po-user-feedback') return 'ask-user';
  if (relativeDirectory.startsWith('layers/')) return 'layer';
  return 'ask-user';
}

export function packageRootFor(name: string): string {
  return path.resolve(REPOSITORY_ROOT, packageDirectoryFor(name));
}

function createEntry(name: string): PackageMatrixEntry {
  const relativeDirectory = packageDirectoryFor(name);
  return {
    name,
    relativeDirectory,
    layer: packageLayerFor(relativeDirectory),
    resources: [],
    contributions: NATIVE_CONTRIBUTIONS[name] ?? [],
    removedExports: REMOVED_OWN_EXPORTS[name] ?? [],
  };
}

const packageEntries = OWNED_PACKAGE_NAMES.map(createEntry);

export const PACKAGE_MATRIX: readonly PackageMatrixEntry[] = packageEntries.map((entry) => {
  const resources = PACKAGE_RESOURCES[entry.name] ?? [];
  return {
    ...entry,
    resources,
  };
});

export const NATIVE_PACKAGE_ENTRIES = PACKAGE_MATRIX.filter((entry) => entry.contributions.length > 0);
export const NATIVE_CONTRIBUTION_ENTRIES = PACKAGE_MATRIX.flatMap((entry) =>
  entry.contributions.map((contribution) => ({ ...contribution, name: entry.name })),
);

export const RESOURCES_BY_PACKAGE: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  PACKAGE_MATRIX.filter((entry) => entry.resources.length > 0).map((entry) => [entry.name, entry.resources]),
);

export const RMUX_TARGETS: readonly RunnerNativeTarget[] = [
  { platform: 'darwin', architecture: 'arm64', packageName: '@agimon-ai/po-runner-rmux-darwin-arm64' },
  { platform: 'darwin', architecture: 'x64', packageName: '@agimon-ai/po-runner-rmux-darwin-x64' },
  { platform: 'linux', architecture: 'arm64', packageName: '@agimon-ai/po-runner-rmux-linux-arm64' },
  { platform: 'linux', architecture: 'x64', packageName: '@agimon-ai/po-runner-rmux-linux-x64' },
];

export const RTK_TARGETS: readonly RunnerNativeTarget[] = [
  { platform: 'darwin', architecture: 'arm64', packageName: '@agimon-ai/po-runner-rtk-darwin-arm64' },
  { platform: 'darwin', architecture: 'x64', packageName: '@agimon-ai/po-runner-rtk-darwin-x64' },
  { platform: 'linux', architecture: 'arm64', packageName: '@agimon-ai/po-runner-rtk-linux-arm64' },
  { platform: 'linux', architecture: 'x64', packageName: '@agimon-ai/po-runner-rtk-linux-x64' },
];

export const FORBIDDEN_PACK_CONTENT = [
  '"workspace:',
  "'workspace:",
  '"link:',
  "'link:",
  'packages/rigs/',
  '/.git/',
  '\\ .git\\',
  '@agimonai/rig-',
  '@agimonai/',
  '@agiflowai/',
  'po-capabilities',
  'extensions/po',
] as const;

export function packageEntryFor(name: string): PackageMatrixEntry {
  const entry = PACKAGE_MATRIX.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`No package matrix entry is registered for ${name}`);
  return entry;
}
