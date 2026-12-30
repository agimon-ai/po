import type { ConfigEnvironment } from '../config/core';

export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
export const REPOSITORY_DIRECTORY_MODE = 0o755;
export const REPOSITORY_FILE_MODE = 0o644;
export const PO_DIRECTORY = '.po';

/** The global seed files are processed in this fixed order. */
export const GLOBAL_PO_SEED_FILES = ['config.yaml', 'presets.yaml', 'domains.yaml', 'profiles.yaml'] as const;

export type PoSeedFile = (typeof GLOBAL_PO_SEED_FILES)[number];

/** Personal-only: a repository pin would override the layout the person picks during onboarding. */
const WEB_TEMPLATE_SEED = `# Default web layout, resolved against the installed web template packages.
web:
  template: po-template-elegant

`;

/** Portable defaults for a new global Po configuration directory. */
export const PO_CONFIG_TEMPLATES: Readonly<Record<PoSeedFile, string>> = {
  'config.yaml': `projectTrust: ask

${WEB_TEMPLATE_SEED}
# Shared lint and operation review defaults. Directory llm.providers and the
# po-lint preset's reviewModel come first. Subagent models come after this list.
# review:
#   model: provider/model-id
#   thinking: medium
#   fallbackModels: [provider/alternate:low]
#   timeoutMs: 60000
#   fallback: configured # or any to allow other available models

# Workspace declarations belong in the repository's .po/workspaces.yaml, not this personal file.
# Entries accept name, path (default .), alias, instructions and free-form metadata.
# Daily Work voice is opt-in. Its model is optional: unset uses the Fast model tier.
# voice:
#   autoCapture:
#     model: provider/model-id
#     startPhrases:
#       - hey po
#     stopPhrases:
#       - stop speaking
#     utteranceIdleMs: 3000
#     # Long prompts only: open a draft, keep talking, then send it in one piece.
#     # Short utterances are delivered as you finish them and need no phrase.
#     composeOpenPhrases:
#       - hey po
#     composeSendPhrases:
#       - that's it
#     composeCancelPhrases:
#       - scratch that
#     # Endpoint window while a draft collects, so a short command lands on its own.
#     composeUtteranceIdleMs: 1200
#     # Silence before Voice reminds you a draft is open. 0 turns the reminder off.
#     composeNudgeMs: 10000
#     tts:
#       engine: macos-say
#       voice: Samantha
#       rate: 190
`,
  'presets.yaml': `# A layer is a reusable named bundle of packages, built-in or local extensions,
# and hook groups. Presets below choose which layers load together for a session.
#
# Layers and presets defined here apply to every repository. A repository's own
# .po/presets.yaml is read after this file and replaces any layer or preset of the
# same name, so a repository can override one entry without restating the rest.
#
# Add a layer by giving it a unique name under layers. Local Pi scripts belong
# under extensions, while installed Pi packages belong under packages:
#   review-tools:
#     extensions:
#       - './extensions/local-review.ts'
#     packages:
#       - '@scope/review-extension'
# A bare extension name selects a Po built-in. A path beginning with ./ or
# ../ loads a custom script or extension directory. A bare package loads its
# ordered package.json pi.extensions entries, while an exported subpath selects
# one adapter. Relative paths resolve beside this file here (~/.po), or
# from the repository root in .po/presets.yaml.
#
# Use a package mapping when that package accepts configuration. Configuration
# belongs under the package entry that consumes it, not beside packages.
# The top-level default bundle loads before every preset. Replace this whole
# packages list to customize the distribution defaults. Po core packages
# remain active independently of this list.
default:
  packages:
    - '@agimon-ai/po-help'
    - '@agimon-ai/po-goal'
    - '@agimon-ai/po-voice'
    - '@agimon-ai/po-runner'
    - '@agimon-ai/po-codemode'
    - '@agimon-ai/po-read'
    - '@agimon-ai/po-grep'
    - '@agimon-ai/po-edit'
    - '@agimon-ai/po-file-edit'
    - '@agimon-ai/po-space'
    - '@agimon-ai/po-plan'
    - '@agimon-ai/po-computer-use'
    - '@agimon-ai/po-log'
    - '@agimon-ai/po-mcp'
    - '@agimon-ai/po-prompt'
    - '@agimon-ai/po-template-advanced'
    - '@agimon-ai/po-template-elegant'
    - '@agimon-ai/po-template-desktop'
    - '@agimon-ai/po-backdrop-bamboo'
    # Sign-in for this host. Remove it to keep pairing-only access.
    - '@agimon-ai/po-auth-server'
layers:
  # Durable scheduling. Keep this in the home default preset.
  calendar:
    packages:
      - '@agimon-ai/po-calendar'
  # Workflow graphs, launch, recovery and the
  # workflow/dynamicWorkflow code-mode namespaces.
  # Remove 'workflow' from a preset to turn it off there.
  workflow:
    packages:
      - '@agimon-ai/po-workflow'
  coding:
    packages:
      - '@agimon-ai/po-lint'
  team:
    packages:
      - name: '@agimon-ai/po-team'
        # Optional Team configuration. Uncomment and choose models available to Pi.
        # config:
        #   models:
        #     - model: openai-codex/gpt-5.6-luna
        #       thinking: xhigh
        #   # Tool names excluded from subagents launched by this package. These
        #   # remove model-visible tools while preserving hidden team transport.
        #   excludeTools: [ask_user_question, intercom, subagent]
  ask-user:
    packages:
      - '@agimon-ai/po-user-feedback'
  task:
    packages:
      - '@agimon-ai/po-task'
      - '@agimon-ai/po-blocker'
      - '@agimon-ai/po-routine'
  sandbox:
    packages:
      - '@agimon-ai/po-sandbox'
  design:
    packages:
      - '@agimon-ai/po-style-system'
  llm:
    packages:
      - '@agimon-ai/po-model-guidance'
      - '@agimon-ai/po-gateway'
  source-control:
    packages:
      - '@agimon-ai/po-git'
  image-gen:
    packages:
      - '@agimon-ai/po-image-gen'
  # Excel workbooks as an Author canvas, and the spreadsheet code-mode namespace.
  spreadsheet:
    packages:
      - '@agimon-ai/po-spreadsheet'
  web-search:
    packages:
      - '@agimon-ai/po-web-search'
  browser:
    packages:
      - '@agimon-ai/po-browse'
  # Extra languages for Po's own interface, notifications and replies.
  lang:
    packages:
      - '@agimon-ai/po-lang-vi'
      - '@agimon-ai/po-lang-zh'
# A preset explains when it should be used and names its ordered layers.
# Add another entry under preset, then select it with
# po --preset <name>. Change defaultPreset to make it the default.
defaultPreset: copilot
preset:
  minimal:
    description: Lean preset with Team delegation and persistent tasks.
    layers: [team, task, llm, workflow, calendar]
  copilot:
    description: General-purpose coding preset with delegation, persistent tasks, supervised commands, and structured user feedback.
    layers: [coding, team, ask-user, task, sandbox, llm, source-control, design, image-gen, spreadsheet, web-search, browser, workflow, calendar, lang]
  examples:
    description: Base preset for the repository's plugin and workflow examples.
    layers: [workflow]
  # review:
  #   description: Focused review preset for inspecting changes and reporting risks.
  #   layers: [team, task, ask-user]
`,
  'domains.yaml': `# Plugins are named once in this catalog, then selected by one or more domains.
# Po automatically inspects personal and repository Codex marketplaces.
# Each configured root may also be a folder whose direct children are plugins;
# use roots: [plugins] to discover a repository plugin folder without one entry
# per plugin. Discovery never scans recursively.
defaultDomains: [default]
plugins:
  roots: []
  entries: {}
  # Local paths resolve beside this file in ~/.po. Repository paths in a
  # repository .po/domains.yaml resolve from that repository root.
  # entries:
  #   development:
  #     source: local
  #     path: plugins/development
  #   remote-review:
  #     source: url
  #     url: https://github.com/acme/review-plugin.git
  #     ref: v1.2.0
  #   published-review:
  #     source: npm
  #     package: '@acme/review-plugin'
  #     version: 1.2.0
# Domains carry descriptions and refer to catalog names, not filesystem paths.
domains:
  default:
    description: Shared skills and repository MCP only.
    plugins: []
  # development:
  #   description: TypeScript implementation and review tools.
  #   plugins:
  #     - development
  #     # Mapping form can load only selected resources from a shared plugin.
  #     - name: remote-review
  #       skills: [typescript]
  #       agents: [reviewer]
  #       hooks: false
  #       mcp: true
  #   # Set false only when this domain should omit shared .claude/skills.
  #   sharedSkills: false
  #   # Domain mcp is an allowlist over servers configured elsewhere, not a
  #   # request to start new ones. Listing servers here drops the tool schemas
  #   # of the ones left out, usually the largest context saving a domain can
  #   # make. Run po --explain to see the token cost before and after.
  #   # Filtering applies only when every selected domain declares mcp, so a
  #   # selection mixing this with a domain that omits it stays unfiltered.
  #   mcp:
  #     servers: [code-intel]
  #     proxy: [repository-search]
# Select it with po --domains development, or add it to defaultDomains.
#
# Aliases let one selection enable multiple domains. Replace the empty mapping
# below with entries like the commented example.
aliases: {}
# aliases:
#   work: [default, development]
`,
  'profiles.yaml': `# Profiles select a persona and optional environment defaults for a session.
# Each configured root may itself be a profile or contain direct-child profile
# folders. A folder is discovered when it contains profile.md, SOUL.md, or
# AGENTS.md; discovery never scans recursively.
profiles:
  roots: []
  entries: {}
  # Roots resolve beside this file in ~/.po. Repository roots in a
  # repository .po/profiles.yaml resolve from that repository root.
  # roots: [agents/acme]
  # Explicit entries override an automatically discovered folder of the same
  # name. Environment values must be strings; already exported values win.
  # entries:
  #   writer:
  #     persona: agents/special/writer
  #     env:
  #       BRAND: acme
  #       TONE: concise
# Po Pi concatenates profile.md, SOUL.md, then AGENTS.md for the persona.
# Select one with: po --profile writer
`,
};

/** Standalone defaults for a repository that is trying Po through Po. */
export const REPOSITORY_PO_CONFIG_TEMPLATES: Readonly<Record<PoSeedFile, string>> = {
  'config.yaml': PO_CONFIG_TEMPLATES['config.yaml'].replace(WEB_TEMPLATE_SEED, ''),
  'presets.yaml': `# Repository-local layers and presets. These entries override personal
# entries with the same name from ~/.po/presets.yaml.
# This repository-local default replaces the personal top-level default as one
# whole package list. Edit it to customize the standalone package baseline.
default:
  packages:
    - '@agimon-ai/po-help'
    - '@agimon-ai/po-goal'
    - '@agimon-ai/po-voice'
    - '@agimon-ai/po-runner'
    - '@agimon-ai/po-codemode'
    - '@agimon-ai/po-read'
    - '@agimon-ai/po-grep'
    - '@agimon-ai/po-edit'
    - '@agimon-ai/po-file-edit'
    - '@agimon-ai/po-space'
    - '@agimon-ai/po-plan'
    - '@agimon-ai/po-computer-use'
    - '@agimon-ai/po-log'
    - '@agimon-ai/po-mcp'
    - '@agimon-ai/po-prompt'
    - '@agimon-ai/po-template-advanced'
    - '@agimon-ai/po-template-elegant'
    - '@agimon-ai/po-template-desktop'
    - '@agimon-ai/po-backdrop-bamboo'
layers:
  # Durable scheduling. Keep this in the home default preset.
  calendar:
    packages:
      - '@agimon-ai/po-calendar'
  # Workflow graphs, launch, recovery and the
  # workflow/dynamicWorkflow code-mode namespaces.
  # Remove 'workflow' from a preset to turn it off there.
  workflow:
    packages:
      - '@agimon-ai/po-workflow'
  coding:
    packages:
      - '@agimon-ai/po-lint'
  team:
    packages:
      - name: '@agimon-ai/po-team'
  ask-user:
    packages:
      - '@agimon-ai/po-user-feedback'
  task:
    packages:
      - '@agimon-ai/po-task'
      - '@agimon-ai/po-blocker'
      - '@agimon-ai/po-routine'
  sandbox:
    packages:
      - '@agimon-ai/po-sandbox'
  design:
    packages:
      - '@agimon-ai/po-style-system'
  llm:
    packages:
      - '@agimon-ai/po-model-guidance'
      - '@agimon-ai/po-gateway'
  source-control:
    packages:
      - '@agimon-ai/po-git'
  image-gen:
    packages:
      - '@agimon-ai/po-image-gen'
  spreadsheet:
    packages:
      - '@agimon-ai/po-spreadsheet'
  web-search:
    packages:
      - '@agimon-ai/po-web-search'
  browser:
    packages:
      - '@agimon-ai/po-browse'
  # Extra languages for Po's own interface, notifications and replies.
  lang:
    packages:
      - '@agimon-ai/po-lang-vi'
      - '@agimon-ai/po-lang-zh'
defaultPreset: copilot
preset:
  minimal:
    description: Lean preset with Team delegation and persistent tasks.
    layers: [team, task, llm, workflow, calendar]
  copilot:
    description: General-purpose coding preset with delegation, persistent tasks, supervised commands, and structured user feedback.
    layers: [coding, team, ask-user, task, sandbox, llm, source-control, design, image-gen, spreadsheet, web-search, browser, workflow, calendar, lang]
  examples:
    description: Base preset for the repository's plugin and workflow examples.
    layers: [workflow]
`,
  'domains.yaml': `# Repository-local plugin catalog and domain selection.
defaultDomains: [default]
plugins:
  roots: []
  entries: {}
domains:
  default:
    description: Shared skills and repository MCP only.
    plugins: []
aliases: {}
`,
  'profiles.yaml': `# Repository-local persona roots and environment defaults.
profiles:
  roots: []
  entries: {}
`,
};

/** Result of filling a Po seed directory. File arrays contain names in seed order. */
export interface GlobalPoInitResult {
  directory: string;
  created: string[];
  preserved: string[];
  /** Existing files overwritten from the template. Only ever non-empty under `force`. */
  replaced: string[];
}

export interface RepositoryPoInitOptions {
  /**
   * Overwrite existing seed files instead of preserving them.
   *
   * Off by default: init is safe to re-run, and hand-edited config is the
   * normal case rather than the exception.
   */
  force?: boolean;
}

export interface GlobalPoInitOptions extends RepositoryPoInitOptions {
  /** Admitted environment. Its `PO_HOME` selects the directory to seed; omission seeds `<home>/.po`. */
  environment?: ConfigEnvironment;
}
export type RepositoryPoInitResult = GlobalPoInitResult;
