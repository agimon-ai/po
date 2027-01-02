import { createHostConfigService, globalPoConfigDirectory } from '@agimon-ai/po-config';
import { buildPersonaPromptAsync } from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { buildSkillCatalog, counter } from '@agimon-ai/po-skill/catalog';

import { cliHost } from '../../../bin/hostBootstrap';
import { createCliPlatform } from '../../../bin/hostBootstrap';
import type { HarnessContext } from '../../../builders/cli/harnessContext';
import type { HarnessOptions } from '../../../composition/types/harness';
import { cliText } from '../../locale';
import { BaseCommand } from '../baseCommand';
import { type McpServerCost, priceMcpToolSchemas } from './mcpSchemaCost';

/**
 * What the selection costs before the first prompt, in tokens.
 *
 * Every figure is an estimate of what the provider will be sent, not a billed
 * total: skills are counted from files on disk and MCP tools from the schemas
 * their servers advertise, both with the same tokenizer.
 */
export interface MatrixCost {
  /** The always-on skill block Pi puts in the system prompt. */
  skillPromptTokens: number;
  /** Skill bodies on disk, read only when a skill is invoked. */
  skillBodyTokens: number;
  /** The persona prompt, when a profile selected one. */
  personaTokens: number;
  /** Always-on tool schemas, per configured MCP server. */
  mcpServers: McpServerCost[];
  mcpToolTokens: number;
}

export interface MatrixExplanation {
  preset: string;
  modes?: string[];
  profile?: string;
  persona?: string;
  domains: string[];
  plugins: string[];
  layers: string[];
  skillDirectories: string[];
  skillCount: number;
  agentCount: number;
  agentDirectories: string[];
  mcpConfigPath?: string;
  mcpServers: string[];
  mcpProxyUpstreams?: string[];
  mcpFiltered: boolean;
  cost?: MatrixCost;
}

async function readMcpServers(configPath: string): Promise<Record<string, unknown>> {
  const content = getOrThrow(
    await cliHost.files(cliHost.path.dirname(configPath)).readTextFile(configPath, BACKGROUND_CONTEXT),
  );
  const config = JSON.parse(content) as { mcpServers?: Record<string, unknown> };
  return config.mcpServers ?? {};
}

/**
 * Renders the resolved matrix for --explain. Composition spans three config
 * files, so this answers "why is that loaded" in one command instead of a
 * manual trace through domains, presets, and plugin subsets.
 */
export function explainMatrix(explanation: MatrixExplanation): string {
  const section = (label: string, values: string[], empty = cliText('cli.explain.none', '(none)')): string =>
    `${label}:\n${values.length === 0 ? `  ${empty}` : values.map((value) => `  ${value}`).join('\n')}\n`;

  return [
    cliText('cli.explain.heading', 'po resolved matrix\n\n'),
    cliText('cli.explain.preset', 'preset: {value1}\n\n', { value1: explanation.preset }),
    section(cliText('cli.explain.modes', 'modes'), explanation.modes ?? []),
    '\n',
    section(
      cliText('cli.explain.profile', 'profile'),
      explanation.profile ? [explanation.profile] : [],
      cliText('cli.explain.none', '(none)'),
    ),
    '\n',
    section(
      cliText('cli.explain.persona', 'persona'),
      explanation.persona ? [explanation.persona] : [],
      cliText('cli.explain.none', '(none)'),
    ),
    '\n',
    section(cliText('cli.explain.domains', 'domains (content)'), explanation.domains),
    '\n',
    section(
      cliText('cli.explain.layers', 'layers (behavior, from the preset)'),
      explanation.layers,
      cliText('cli.explain.coreOnly', 'core only'),
    ),
    '\n',
    section(
      cliText('cli.explain.plugins', 'plugins'),
      explanation.plugins.map((directory) => cliHost.path.basename(directory)),
    ),
    '\n',
    section(
      cliText('cli.explain.skillPaths', 'skill paths'),
      explanation.skillDirectories.map((directory) => cliHost.path.relative(process.cwd(), directory)),
    ),
    '\n',
    section(
      explanation.mcpFiltered
        ? cliText('cli.explain.filteredMcp', 'mcp servers (filtered by domain allowlist)')
        : cliText('cli.explain.unfilteredMcp', 'mcp servers (unfiltered)'),
      explanation.mcpServers,
      cliText('cli.explain.mcpDisabled', '(mcp disabled)'),
    ),
    '\n',
    explanation.mcpProxyUpstreams
      ? section(cliText('cli.explain.mcpProxy', 'mcp proxy upstreams (filtered)'), explanation.mcpProxyUpstreams)
      : cliText(
          'cli.explain.allUpstreams',
          'mcp proxy upstreams:\n  (unfiltered, every upstream in mcp-config.yaml)\n',
        ),
    '\n',
    cliText('cli.explain.skills', 'skills: {value1} (from {value2} paths)\n', {
      value1: explanation.skillCount,
      value2: explanation.skillDirectories.length,
    }),
    cliText('cli.explain.agents', 'agents: {value1}\n', { value1: explanation.agentCount }),
    cliText('cli.explain.mcpConfig', 'mcp config: {value1}\n', {
      value1: explanation.mcpConfigPath ?? cliText('cli.explain.disabled', '(disabled)'),
    }),
    explanation.cost ? renderCost(explanation.cost) : '',
  ].join('');
}

const TOKEN_COLUMN = 9;

function tokenLine(label: string, tokens: number, note = ''): string {
  const row = `  ${label.padEnd(16)}${tokens.toLocaleString('en-US').padStart(TOKEN_COLUMN)}`;
  return `${note ? `${row}  ${note}` : row}\n`;
}

/**
 * The bill, rendered last so the sections above keep their order.
 *
 * Skill and persona figures are derived from files on disk and MCP figures
 * from a cached handshake, so two runs of the same selection print the same
 * numbers and a reader can reproduce them without trusting this output.
 */
function renderCost(cost: MatrixCost): string {
  const startup = cost.skillPromptTokens + cost.personaTokens + cost.mcpToolTokens;
  const unpriced = cost.mcpServers.filter((server) => server.unavailable);
  return [
    cliText('cli.explain.cost', '\ncontext cost (tokens)\n'),
    tokenLine(
      cliText('cli.explain.skillsPrompt', 'skills prompt'),
      cost.skillPromptTokens,
      cliText('cli.explain.alwaysOn', 'always on'),
    ),
    tokenLine(
      cliText('cli.explain.persona', 'persona'),
      cost.personaTokens,
      cliText('cli.explain.alwaysOn', 'always on'),
    ),
    tokenLine(cliText('cli.explain.mcpTools', 'mcp tools'), cost.mcpToolTokens, mcpNote(cost.mcpServers)),
    tokenLine(cliText('cli.explain.startupTotal', 'startup total'), startup),
    tokenLine(
      cliText('cli.explain.skillBodies', 'skill bodies'),
      cost.skillBodyTokens,
      cliText('cli.explain.onDemand', 'read on demand'),
    ),
    ...cost.mcpServers.filter((server) => !server.unavailable).map(serverLine),
    unpriced.length > 0
      ? cliText('cli.explain.notPriced', '\n  Not priced: {value1}\n', {
          value1: unpriced.map((server) => `${server.name} (${server.unavailable})`).join(', '),
        })
      : '',
    cliText(
      'cli.explain.excludesExtensions',
      '\n  Excludes skills contributed by extensions, which register after startup.\n',
    ),
  ].join('');
}

function mcpNote(servers: McpServerCost[]): string {
  const priced = servers.filter((server) => !server.unavailable);
  if (priced.length === 0) return cliText('cli.explain.alwaysOn', 'always on');
  const tools = priced.reduce((total, server) => total + server.toolCount, 0);
  return priced.length === 1
    ? cliText('cli.explain.toolsOneServer', 'always on, {tools} tools from {servers} server', {
        tools,
        servers: priced.length,
      })
    : cliText('cli.explain.toolsManyServers', 'always on, {tools} tools from {servers} servers', {
        tools,
        servers: priced.length,
      });
}

function serverLine(server: McpServerCost): string {
  return tokenLine(
    `  ${server.name}`,
    server.tokens,
    server.cached ? cliText('cli.explain.cached', 'cached') : cliText('cli.explain.measured', 'measured now'),
  );
}

/** Prints the fully resolved matrix instead of launching Pi. */
async function costExplain(context: HarnessContext): Promise<MatrixCost | undefined> {
  const { options, resources } = context;
  try {
    const platform = createCliPlatform();
    const files = platform.env(options.repoRoot);
    const homeDirectory = options.homeDirectory ?? platform.homeDirectory;
    const [catalog, countTokens] = await Promise.all([
      buildSkillCatalog({
        path: cliHost.path,
        repoRoot: options.repoRoot,
        fs: files,
        hostConfig: createHostConfigService({
          path: cliHost.path,
          fs: files,
          homeDirectory,
          environment: context.environment,
        }),
        activeSkillDirectories: resources.skillDirectories,
        extensionSources: [],
        homeDirectory: options.homeDirectory,
        environment: context.environment,
      }),
      counter(),
    ]);
    const persona = context.personaDirectory
      ? await buildPersonaPromptAsync(
          files,
          context.personaRoot ?? options.repoRoot,
          context.personaDirectory,
          BACKGROUND_CONTEXT,
          cliHost.path,
          context.personaInstructions,
        )
      : undefined;
    const mcp = resources.mcpConfigPath
      ? await priceMcpToolSchemas({
          configPath: resources.mcpConfigPath,
          homePoDirectory: globalPoConfigDirectory(homeDirectory, context.environment, cliHost.path),
          cwd: options.repoRoot,
          environment: context.environment,
          countTokens,
        })
      : { servers: [], totalTokens: 0 };
    return {
      skillPromptTokens: catalog.promptTokens,
      skillBodyTokens: catalog.bodyTokens,
      personaTokens: persona ? countTokens(persona) : 0,
      mcpServers: mcp.servers,
      mcpToolTokens: mcp.totalTokens,
    };
  } catch (error) {
    // Pricing reads the skill files, so an unreadable one must not take the
    // whole explanation down: the resolved matrix is the point, the bill is
    // the extra. Reported rather than swallowed.
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      cliText('cli.explain.pricingFailed', '[po] {value1}: could not price the selection: {value2}\n', {
        value1: 'explain',
        value2: detail,
      }),
    );
    return undefined;
  }
}

export async function runExplain(context: HarnessContext): Promise<number> {
  const { options, resources, plugins, mcpAllowlist } = context;
  const cost = await costExplain(context);

  process.stdout.write(
    explainMatrix({
      cost,
      preset: options.preset,
      modes: options.modes,
      profile: context.profile,
      persona: context.personaDirectory,
      domains: options.domains,
      plugins: plugins.map((entry) => entry.directory),
      layers: context.selectedLayers,
      skillDirectories: resources.skillDirectories,
      skillCount: resources.skillCount,
      agentCount: resources.agentCount,
      agentDirectories: resources.agentDirectories,
      mcpConfigPath: resources.mcpConfigPath,
      // Read back from the generated config so this reports what Pi will
      // actually load, not what the allowlist intended.
      mcpServers: resources.mcpConfigPath ? Object.keys(await readMcpServers(resources.mcpConfigPath)) : [],
      mcpProxyUpstreams: mcpAllowlist?.proxy,
      mcpFiltered: Boolean(mcpAllowlist),
    }),
  );
  return 0;
}

/** Compatibility API. Executables call the command function directly. */
export class ExplainCommand extends BaseCommand {
  readonly name = 'explain';

  matches(options: HarnessOptions): boolean {
    return options.explain;
  }

  async execute(context: HarnessContext): Promise<number> {
    return runExplain(context);
  }
}
