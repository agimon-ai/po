import {
  globalPoConfigPath,
  PO_PLANNING_THINKING_LEVELS,
  repositoryPoConfigPath,
  writePoConfigValuesAsync,
  type PoConfigEdit,
} from '@agimon-ai/po-config';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { readTextIfExists, removePath, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { stringify } from 'yaml';

import type { AgentConfig } from '../../types/agent';
import { AgentDiscoveryService } from '../agentDiscovery';
import { parseFrontmatter } from '../agentFrontmatter';
import { resolveNearestProjectAgentDirs } from '../agentProjectRoot';
import { type AvailableModelInfo, selectAvailableModel } from '../modelFallback';
import type {
  TeamAgentDetail,
  TeamAgentRef,
  TeamAgentScope,
  TeamAgentSummary,
  TeamAgentWriteResult,
  TeamConfigOptions,
  TeamGlobalDraft,
  TeamSettingsScope,
  TeamSettingsValues,
  TeamSettingsView,
  TeamSettingsWriteResult,
} from './type';

/** A file this service writes is addressed by its bare name, so package-qualified names stay hand-authored. */
const AGENT_FILE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Matches po-config's `subagents.agents` key rule. */
const CONFIG_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_SPEC = /^\S{1,200}$/;
const LIST_ITEM = /^\S{1,200}$/;
const MAX_AGENT_FILE_CHARACTERS = 65_536;
const MAX_LIST_ITEMS = 50;
const USER_AGENTS_DIR = '.agents';
const AGENTS_DIR = 'agents';
const SUBAGENTS_KEY = 'subagents';
const GLOBAL_WHERE =
  'Global settings belong to your account, so a Po host cannot write them. Add this where you are signed in (Settings, Global); hosts you granted pick it up.';

function fail(message: string): never {
  throw new Error(message);
}

function record(input: unknown, what: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(`Expected ${what} as an object.`);
  return input as Record<string, unknown>;
}

function agentScope(value: unknown): TeamAgentScope {
  return value === 'user' || value === 'workspace' ? value : fail("scope must be 'user' or 'workspace'.");
}

function fileName(value: unknown): string {
  return typeof value === 'string' && AGENT_FILE_NAME.test(value)
    ? value
    : fail(
        'name must be lowercase letters, digits and dashes, starting with a letter or digit, at most 64 characters.',
      );
}

function modelFrom(agent: AgentConfig): TeamAgentSummary['modelFrom'] {
  if (agent.model === undefined) return undefined;
  switch (agent.modelSource?.type) {
    case 'config.subagents.agents':
      return 'agent setting';
    case 'config.subagents.model':
    case 'packages.team.defaultModel':
      return 'team default';
    case 'subagents.defaultModel':
      return 'pi settings';
    default:
      return agent.override ? 'pi settings' : 'agent file';
  }
}

/** `models` undefined means the host cannot list its sign-ins, so nothing is marked unavailable. */
function summary(agent: AgentConfig, models: AvailableModelInfo[] | undefined): TeamAgentSummary {
  const from = modelFrom(agent);
  return {
    name: agent.name,
    description: agent.description,
    source: agent.source,
    path: agent.filePath,
    editable: agent.source !== 'plugin',
    ...(agent.model ? { model: agent.model } : {}),
    ...(from ? { modelFrom: from } : {}),
    ...(agent.model && models && !selectAvailableModel(agent.model, [], models) ? { available: false as const } : {}),
    ...(typeof agent.thinking === 'string' ? { thinking: agent.thinking } : {}),
    ...(agent.tools ? { tools: [...agent.tools, ...(agent.mcpDirectTools ?? []).map((tool) => `mcp:${tool}`)] } : {}),
  };
}

function values(subagents: unknown): TeamSettingsValues {
  return subagents ? (JSON.parse(JSON.stringify(subagents)) as TeamSettingsValues) : {};
}

/** One edit per key the caller named: a value sets it, null clears it. */
function edit(keyPath: string[], value: unknown, check: (value: unknown) => PoConfigEdit['value']): PoConfigEdit[] {
  if (value === undefined) return [];
  return [value === null ? { keyPath } : { keyPath, value: check(value) }];
}

function modelSpec(value: unknown): string {
  return typeof value === 'string' && MODEL_SPEC.test(value.trim())
    ? value.trim()
    : fail('model must be a provider/model spec without spaces, such as anthropic/claude-sonnet-4-5:high.');
}

function thinkingLevel(value: unknown): string {
  return typeof value === 'string' && (PO_PLANNING_THINKING_LEVELS as readonly string[]).includes(value)
    ? value
    : fail(`thinking must be one of: ${PO_PLANNING_THINKING_LEVELS.join(', ')}.`);
}

function nameList(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_LIST_ITEMS ||
    value.some((item) => typeof item !== 'string' || !LIST_ITEM.test(item.trim()))
  )
    fail(`Expected a list of at most ${MAX_LIST_ITEMS} names without spaces.`);
  return [...new Set((value as string[]).map((item) => item.trim()))];
}

/** The same normalized file is reviewed and written, including its final newline. */
export function parseAgentSave(input: unknown) {
  const draft = record(input, '{ scope, name, content }');
  const scope = agentScope(draft.scope);
  const name = fileName(draft.name);
  if (typeof draft.content !== 'string') fail('content must be the whole markdown file.');
  const content = draft.content.endsWith('\n') ? draft.content : `${draft.content}\n`;
  if (content.length > MAX_AGENT_FILE_CHARACTERS)
    fail(`content must be the whole markdown file, at most ${MAX_AGENT_FILE_CHARACTERS} characters.`);
  const { frontmatter, body } = parseFrontmatter(content);
  if (frontmatter.name !== name) fail(`The frontmatter must start with ---, and say name: ${name}.`);
  if (!frontmatter.description?.trim()) fail('The frontmatter needs a one-line description.');
  if (frontmatter.package) fail('Package-qualified agents are hand-authored; remove the package field.');
  if (!body.trim()) fail('Write the agent prompt below the frontmatter.');
  return { scope, name, content };
}

export function parseAgentRef(input: unknown): TeamAgentRef {
  const ref = record(input, '{ scope, name }');
  return { scope: agentScope(ref.scope), name: fileName(ref.name) };
}

/** Execution and approval share validators, trimming and list deduplication. */
export function parseSettingsEdit(input: unknown, perAgent: boolean) {
  const change = record(input, '{ scope, model?, thinking?, fallbackModels?, excludeTools? }');
  if (change.scope !== 'host' && change.scope !== 'workspace' && change.scope !== 'global')
    fail("scope must be 'host', 'workspace' or 'global'.");
  if (perAgent && (typeof change.agent !== 'string' || !CONFIG_AGENT_NAME.test(change.agent)))
    fail('agent must be an agent name from teamConfig.agents().');
  const prefix = perAgent ? [SUBAGENTS_KEY, 'agents', change.agent as string] : [SUBAGENTS_KEY];
  const edits = [
    ...edit([...prefix, 'model'], change.model, modelSpec),
    ...edit([...prefix, 'thinking'], change.thinking, thinkingLevel),
    ...(!perAgent
      ? [
          ...edit([...prefix, 'fallbackModels'], change.fallbackModels, nameList),
          ...edit([...prefix, 'excludeTools'], change.excludeTools, nameList),
        ]
      : []),
  ];
  if (!edits.length) fail('Nothing to change: pass a setting, or null to clear one.');
  const normalized: Record<string, unknown> = { scope: change.scope, ...(perAgent ? { agent: change.agent } : {}) };
  for (const item of edits) normalized[item.keyPath.at(-1)!] = item.value ?? null;
  return { input: normalized, edits };
}

/**
 * Team agents and settings, shared by the Help-only code-mode namespace and any settings surface.
 * Every path goes through the injected FileSystem, so the edge host runs it unchanged.
 */
export function createTeamConfig(options: TeamConfigOptions) {
  const { io, discovery, cwd } = options;
  const configEnvironment = options.configEnvironment ?? io.environment;
  const hostPath = globalPoConfigPath(options.configHomeDirectory ?? io.homeDirectory, configEnvironment, io.path);
  const workspaceRoot = options.workspaceRoot;
  const configRoot = options.configRoot ?? workspaceRoot;
  // A session rooted at home reads Po's home `.po` as the host layer only.
  const workspacePath =
    configRoot &&
    io.path.resolve(repositoryPoConfigPath(configRoot, configEnvironment, io.path)) !== io.path.resolve(hostPath)
      ? repositoryPoConfigPath(configRoot, configEnvironment, io.path)
      : undefined;

  const requireWorkspace = (): string =>
    workspaceRoot ?? fail('This session has no workspace folder. Use the user scope instead.');

  const agentDir = async (scope: TeamAgentScope): Promise<string> => {
    if (scope === 'user') return io.path.join(io.homeDirectory, USER_AGENTS_DIR);
    const root = requireWorkspace();
    const { preferredDir } = await resolveNearestProjectAgentDirs(io, cwd);
    // The nearest agent folder can sit above the repository, such as the one in the home folder.
    const inside = preferredDir && !io.path.relative(root, preferredDir).startsWith('..');
    return inside ? preferredDir : io.path.join(root, io.configDirName, AGENTS_DIR);
  };

  const ownFile = async (scope: TeamAgentScope, name: string): Promise<AgentConfig | undefined> => {
    const source = scope === 'user' ? 'user' : 'project';
    return (await discovery.discover(cwd, source)).agents.find(
      (agent) => agent.name === name && agent.source === source,
    );
  };

  const visibleAt = async (name: string): Promise<string | undefined> =>
    (await discovery.discover(cwd, 'both')).agents.find((agent) => agent.name === name)?.filePath;

  const readValues = async (filePath: string): Promise<TeamSettingsValues> => {
    const source = filePath === hostPath ? options.hostConfig() : options.workspaceConfig();
    if (!source) throw new Error('Team settings are unavailable.');
    const layer = await source.read();
    if (layer.path !== filePath) throw new Error('Team settings belong to another scope.');
    return values(layer.settings.subagents);
  };

  const target = (scope: unknown): { scope: 'host' | 'workspace'; path: string } => {
    const chosen = scope as TeamSettingsScope;
    if (chosen === 'host') return { scope: chosen, path: hostPath };
    if (chosen === 'workspace')
      return {
        scope: chosen,
        path: workspacePath ?? fail('This session has no workspace config.yaml apart from the host one. Use host.'),
      };
    return fail("scope must be 'host', 'workspace' or 'global'.");
  };

  /** The person's sign-in authorizes Global writes, so the host hands back what to paste instead. */
  const draftGlobal = (edits: PoConfigEdit[]): TeamGlobalDraft => {
    const document: Record<string, unknown> = {};
    for (const { keyPath, value } of edits) {
      if (value === undefined) continue;
      let node = document;
      for (const key of keyPath.slice(0, -1)) node = (node[key] ??= {}) as Record<string, unknown>;
      node[keyPath.at(-1)!] = value;
    }
    return {
      scope: 'global',
      applied: false,
      yaml: Object.keys(document).length > 0 ? stringify(document) : '',
      remove: edits.filter((change) => change.value === undefined).map((change) => change.keyPath.join('.')),
      where: GLOBAL_WHERE,
    };
  };

  const write = async (
    scope: unknown,
    edits: PoConfigEdit[],
    nothing: string,
  ): Promise<TeamSettingsWriteResult | TeamGlobalDraft> => {
    if (edits.length === 0) fail(nothing);
    if (scope === 'global') return draftGlobal(edits);
    const file = target(scope);
    await writePoConfigValuesAsync(io.fs, file.path, edits, io.context, {
      path: io.path,
      scope: file.scope === 'host' ? 'host' : 'repository',
    });
    discovery.invalidate();
    return { ...file, values: await readValues(file.path), appliesTo: 'new sessions' };
  };

  // Read-only previews use the normal config merge and agent precedence without changing disk.
  const previewFs = (filePath: string, content: string) =>
    new Proxy(io.fs, {
      get(fs, key) {
        if (key === 'readTextFile')
          return (requested: string, context: Parameters<typeof io.fs.readTextFile>[1]) =>
            io.path.resolve(requested) === io.path.resolve(filePath)
              ? Promise.resolve({ ok: true, value: content })
              : fs.readTextFile(requested, context);
        const value = Reflect.get(fs, key);
        return typeof value === 'function' ? value.bind(fs) : value;
      },
    });

  return {
    async approvalDetails(
      member: string,
      input: unknown,
      t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
        _key,
        fallback,
        vars,
      ) => formatMessage(fallback, vars),
    ): Promise<{ label: string; value: string }[]> {
      if (member === 'saveAgent' || member === 'removeAgent') {
        const ref = parseAgentRef(input);
        const found = await ownFile(ref.scope, ref.name);
        const filePath = found?.filePath ?? io.path.join(await agentDir(ref.scope), `${ref.name}.md`);
        const rows = [
          { label: t('team.approval.name', 'Name'), value: ref.name },
          { label: t('team.approval.scope', 'Scope'), value: ref.scope },
          { label: t('team.approval.file', 'File'), value: filePath },
        ];
        if (member === 'saveAgent') {
          rows.push({
            label: t('team.approval.replaces', 'Replaces existing file'),
            value:
              (await readTextIfExists(io.fs, filePath, io.context)) === undefined
                ? t('team.approval.no', 'No')
                : t('team.approval.yes', 'Yes'),
          });
        } else {
          if (!found) fail(`No ${ref.scope} agent named '${ref.name}'.`);
          const preview = new AgentDiscoveryService(
            { ...io, fs: previewFs(filePath, '') },
            {
              currentOrUndefined: options.effective,
            },
          );
          const next = (await preview.discover(cwd, 'both')).agents.find((agent) => agent.name === ref.name);
          rows.push({
            label: t('team.approval.afterwards', 'Definition afterwards'),
            value: next ? `${next.source}: ${next.filePath}` : t('team.approval.none', 'None'),
          });
        }
        return rows;
      }
      const perAgent = member === 'setAgentModel';
      const parsed = parseSettingsEdit(input, perAgent);
      const file = target(parsed.input.scope);
      const before = await readValues(file.path);
      const after = structuredClone(before);
      const agent = parsed.input.agent as string | undefined;
      const prior = agent ? (before.agents?.[agent] ?? {}) : before;
      const changed = agent ? ((after.agents ??= {})[agent] ??= {}) : after;
      for (const item of parsed.edits) {
        const key = item.keyPath.at(-1)!;
        if (item.value === undefined) delete (changed as Record<string, unknown>)[key];
        else (changed as Record<string, unknown>)[key] = item.value;
      }
      const workspace = options.workspaceConfig() ?? fail('Workspace settings are unavailable.');
      const inherited = (await workspace.merged({ scope: file.scope, text: stringify({ subagents: after }) }))
        .subagents;
      const preview = agent
        ? new AgentDiscoveryService(io, {
            currentOrUndefined: async () => ({
              defaults: inherited,
              ...(inherited?.model ? { models: [inherited.model] } : {}),
            }),
          })
        : undefined;
      const nextAgent = preview
        ? (await preview.discover(cwd, options.agentScope ?? 'both')).agents.find((item) => item.name === agent)
        : undefined;
      const show = (value: unknown): string =>
        value === undefined
          ? t('team.approval.notSet', 'not set')
          : Array.isArray(value)
            ? value.join(', ') || t('team.approval.emptyList', '(empty list)')
            : typeof value === 'string'
              ? value
              : fail('Unexpected setting value.');
      return [
        { label: t('team.approval.scope', 'Scope'), value: file.scope },
        { label: t('team.approval.file', 'File'), value: file.path },
        ...(agent ? [{ label: t('team.approval.agent', 'Agent'), value: agent }] : []),
        ...parsed.edits.map((item) => {
          const key = item.keyPath.at(-1)!;
          const fallback = agent
            ? (inherited?.agents?.[agent]?.[key as 'model' | 'thinking'] ?? nextAgent?.[key as 'model' | 'thinking'])
            : inherited?.[key as keyof TeamSettingsValues];
          const cleared =
            fallback !== undefined
              ? t('team.approval.inherits', 'cleared; inherits {value}', { value: show(fallback) })
              : agent
                ? t('team.approval.inheritsAgent', 'cleared; inherits agent file, then Team defaults or Pi settings')
                : key === 'excludeTools' || key === 'fallbackModels'
                  ? t('team.approval.inheritsPackage', 'cleared; inherits Team package defaults, if set')
                  : t(
                      'team.approval.inheritsDefaults',
                      'cleared; inherits Team package defaults or Pi settings, if set',
                    );
          return {
            label: key,
            value: `${show((prior as Record<string, unknown>)[key])} → ${item.value === undefined ? cleared : show(item.value)}`,
          };
        }),
      ];
    },

    async agents(): Promise<TeamAgentSummary[]> {
      const { agents } = await discovery.discover(cwd, options.agentScope ?? 'both');
      const models = await options.availableModels?.();
      return agents.map((agent) => summary(agent, models)).sort((left, right) => left.name.localeCompare(right.name));
    },

    async agent(input: unknown): Promise<TeamAgentDetail> {
      const { name } = record(input, '{ name }');
      if (typeof name !== 'string' || !name) fail('name is required. Call teamConfig.agents() for names.');
      const found = (await discovery.discover(cwd, options.agentScope ?? 'both')).agents.find(
        (agent) => agent.name === name,
      );
      if (!found) fail(`No agent named '${name}'. Call teamConfig.agents() for names.`);
      const models = await options.availableModels?.();
      return { ...summary(found, models), content: (await readTextIfExists(io.fs, found.filePath, io.context)) ?? '' };
    },

    async saveAgent(input: unknown): Promise<TeamAgentWriteResult> {
      const { scope, name, content } = parseAgentSave(input);
      const filePath = (await ownFile(scope, name))?.filePath ?? io.path.join(await agentDir(scope), `${name}.md`);
      await writeFileAtomic(io.fs, filePath, content, io.context, io.path);
      discovery.invalidate();
      return { scope, name, path: filePath, visible: (await visibleAt(name)) === filePath };
    },

    async removeAgent(input: unknown): Promise<TeamAgentWriteResult> {
      const parsed = parseAgentRef(input);
      const found = await ownFile(parsed.scope, parsed.name);
      if (!found)
        fail(`No ${parsed.scope} agent named '${parsed.name}'. Call teamConfig.agents() for names and sources.`);
      await removePath(io.fs, found.filePath, io.context);
      discovery.invalidate();
      // Visible afterwards means another definition, such as a builtin, now answers to the name.
      return { ...parsed, path: found.filePath, visible: (await visibleAt(parsed.name)) !== undefined };
    },

    async settings(): Promise<TeamSettingsView> {
      return {
        effective: values((await options.effective())?.defaults),
        host: { path: hostPath, values: await readValues(hostPath) },
        ...(workspacePath ? { workspace: { path: workspacePath, values: await readValues(workspacePath) } } : {}),
      };
    },

    async setDefaults(input: unknown): Promise<TeamSettingsWriteResult | TeamGlobalDraft> {
      const parsed = parseSettingsEdit(input, false);
      return write(parsed.input.scope, parsed.edits, 'Nothing to change.');
    },

    async setAgentModel(input: unknown): Promise<TeamSettingsWriteResult | TeamGlobalDraft> {
      const parsed = parseSettingsEdit(input, true);
      return write(parsed.input.scope, parsed.edits, 'Nothing to change.');
    },
  };
}

export type TeamConfig = ReturnType<typeof createTeamConfig>;
