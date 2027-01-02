export const HELP_COMMAND_NAME = 'po-help';
export const HELP_COMMAND_DESCRIPTION = 'Toggle Help guidance and read-only support diagnostics';
export const HELP_MODE_ID = 'help';
export const HELP_PACKAGE_SOURCE = '@agimon-ai/po-help';
export const HELP_SKILL = {
  name: 'help-how-to-help',
  description:
    'Set up and debug Po agents using installed package guidance and scoped, read-only diagnostics. Diagnose missing capabilities before proposing authorized repairs.',
} as const;
export const HELP_GUIDANCE =
  'Help mode is active. Read help-how-to-help, inspect the available diagnostics, and use the narrowest package guidance for the task. Diagnose before proposing changes. Packages may expose Help-only admin and repair operations; destructive or host-wide writes still require human approval.';
/** Appended to HELP_GUIDANCE only while the selfImprove namespace is mounted, so hosts that cannot reload never see it. */
export const HELP_RELOAD_GUIDANCE =
  'A change on disk is not live until the session picks it up, so finish every settings or plugin change by syncing and reloading (see codemode-how-to-self-improve) and verify the result before reporting it done. ' +
  "After editing settings (.po/config.yaml, presets.yaml, domains.yaml, or a profile's env or binding) outside an applied selfImprove.propose, call selfImprove.refresh({ axes }). " +
  "After changing a plugin's source or build, or adding or removing a package, read selfImprove.status({ scope }), run selfImprove.sync({ scope }) when sources drifted from the synced build, then selfImprove.reload({ scope, packages }) from the main agent; prefer session or workspace scope, and host scope needs the owner's approval with expectedRevisions. " +
  'Report the follow-up outcome to the person and check selfImprove.plugins() after a partial or failed reload. If a change needs a restart (MCP plugins, provider overrides, server runtime, domain scripts), say so instead of calling it reloaded.';
/** Appended only while the brain namespace is mounted, so hosts without code mode are not told to call it. */
export const HELP_BRAIN_GUIDANCE =
  'Po Brain (`brain` in exec, read-only) is your first source on how this Po works, not only a skill finder. Before searching files or guessing, call brain.related({ id }) with the tool, namespace, skill, package or service in question to get its owner, guide and connections. ' +
  "To understand how plugins work together, read brain.services() (who provides and injects each contract, and what is still waiting), brain.graph({ kind: 'backend' }) and brain.slots() (services and UI slots to build on), brain.lifecycle() and brain.operations() (hooks, and the calls they can match) and brain.prompt() (who adds what to this prompt). " +
  'To develop or change a plugin, find the closest existing one in Brain, load help-how-to-create-plugin for the dependency injection and lifecycle rules, start from scaffold, run lint, and confirm the loaded result with brain.node({ id }). codemode-how-to-brain has the method details.';
export const HELP_STATUS_TOOL_NAME = 'help_status';
export const HELP_STATUS_TOOL_DESCRIPTION =
  'Inspect active Help skills, diagnostic tools, contributor ownership, and unavailable contributions in this session. Read-only; does not change selection or permissions.';
export const HELP_STATUS_LIMIT = 128;

export const HELP_CHATGPT_SKILL = {
  name: 'help-how-to-chatgpt-instructions',
  description:
    "Print a paste-ready ChatGPT project instruction (at most 8,000 characters) that routes code-mode work through this session's MCP tools and condenses every AGENTS.md rule. Writes no files.",
} as const;

export const HELP_CODEMODE_SKILL = {
  name: 'help-how-to-codemode-plugin',
  description:
    'Add code-mode support to a Po package: contribute a namespace to exec and discover, replace the direct tool it supersedes, and ship the skill that teaches agents to use it.',
} as const;

export const HELP_NATIVE_SKILL = {
  name: 'help-how-to-native-extension',
  description:
    "Add or change a Po package's phone UI (.native files, native templates) so it mirrors the cockpit, passes the native build, and is approved and verified before it ships.",
} as const;

export const HELP_DASHBOARD_SKILL = {
  name: 'help-how-to-dashboard-extension',
  description:
    'Add plugin sections to Home and Workspace pages with dashboard-tiles on web and native. Choose global or workspace scope, supply tile presentation and navigation, and migrate legacy home-apps cards.',
} as const;
export const HELP_CUSTOMISE_TEMPLATE_SKILL = {
  name: 'help-how-to-customise-template',
  description:
    "Change how the template Po already uses looks, from the person's own package and without Po's source code. Add a backdrop, ambient sound, a composer or empty-state wrapper, a theme, or CSS; covers package setup, install, and checks.",
} as const;
export const HELP_CREATE_TEMPLATE_SKILL = {
  name: 'help-how-to-create-template',
  description:
    "Build a new Po layout (a web and optional phone template) in the person's own package, without Po's source code. Covers the template contract, the public building blocks, a complete starter, install, selection and checks.",
} as const;

export const HELP_SELF_IMPROVE_SKILL = {
  name: 'codemode-how-to-self-improve',
  description:
    "Reload Po's own packages after you edit them, without restarting Po or reopening the session. Use in Help mode after changing a plugin's source or build, or after adding or removing a package.",
} as const;

export const HELP_SESSION_ADMIN_SKILL = {
  name: 'codemode-how-to-session-admin',
  description:
    'In Help mode, request human approval to create an independent session or trusted assistant, or to change the domains of another open session, without coordinator privileges.',
} as const;

export const HELP_BRAIN_SKILL = {
  name: 'codemode-how-to-brain',
  description:
    'Find what connects to any tool, namespace, plugin or skill, discover reachable peer/specialist capabilities, and inspect services, slots, hooks and the system prompt, read-only in any session.',
} as const;
