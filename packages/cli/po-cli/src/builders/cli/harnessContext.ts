import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { resolvePluginEntriesAsync, resolveSharedSkillsAsync } from '@agimon-ai/po-config/domains';
import type { DomainMcpAllowlist, PluginEntry } from '@agimon-ai/po-config/domains';
import { createHarnessSessionAsync } from '@agimon-ai/po-config/harnessStore';
import { readPresetsConfig, resolveLayers, type PresetsConfig } from '@agimon-ai/po-config/presets';
import { applyProfileEnvironment, buildPersonaPromptAsync, resolveProfileAsync } from '@agimon-ai/po-config/profiles';
import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import { PO_USER_MCP_CONFIG_FILE } from '@agimon-ai/po-core/mcpProjection';
import { PO_MCP_SESSION_ENV_VAR } from '@agimon-ai/po-core/mcpSession';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { resolveMcpAllowlistAsync } from '@agimon-ai/po-domain/mcp';
import { materializePluginEntries } from '@agimon-ai/po-domain/plugins';
import { collectResources, type HarnessResources } from '@agimon-ai/po-domain/resources';
import type { InitialProfileOutcome } from '@agimon-ai/po-profile';
import { DEFAULT_THEME_NAME, writeDefaultThemeFile } from '@agimon-ai/po-ui/theme';
import { Effect } from 'effect';

import { cliHost, path, pathDelimiter } from '../../bin/hostBootstrap';
import {
  createHarnessTelemetry,
  HARNESS_EVENT,
  type HarnessTelemetry,
} from '../../composition/runtimeLogSinkTelemetry';
import type { HarnessOptions } from '../../composition/types/harness';

const PRIVATE_FILE_MODE = 0o600;
const RESOLVE_CONFIG_PHASE = 'resolve_config';
const COLLECT_RESOURCES_PHASE = 'collect_resources';
const BUILD_CONTEXT_PHASE = 'build_context';

/**
 * Everything a command needs, resolved once.
 *
 * All three commands need the same expensive preparation (domains resolved,
 * plugins collected into a temp directory, environment assembled), so it is
 * built here and handed to whichever command runs.
 */
export interface HarnessContext {
  options: HarnessOptions;
  environment: Record<string, string | undefined>;
  resources: HarnessResources;
  plugins: PluginEntry[];
  profile?: string;
  /** Completed source-aware launch decision, passed into the session's server scope. */
  initialProfileOutcome?: InitialProfileOutcome;
  /** Settings the profile itself settled, rather than an explicit choice or a default. */
  profileSelectionAxes?: ('preset' | 'domains' | 'model' | 'thinking')[];
  personaDirectory?: string;
  /** Root personaDirectory resolves against, when a profile supplied one. */
  personaRoot?: string;
  /** The profile's own file for the AGENTS.md slot, when it names one. */
  personaInstructions?: string;
  mcpAllowlist?: DomainMcpAllowlist;
  presetsConfig: PresetsConfig;
  selectedLayers: string[];
  defaultThemePath: string;
  cleanup(): Promise<void>;
}

/** Resolves the optional persona and environment profile selected for this run. */
export async function resolveHarnessProfile(options: HarnessOptions): Promise<AgentProfile | undefined> {
  if (!options.profile) return undefined;
  const root = options.configRoot ?? options.repoRoot;
  return resolveProfileAsync(
    cliHost.files(root),
    root,
    options.profile,
    BACKGROUND_CONTEXT,
    options.homeDirectory ?? cliHost.homeDirectory,
    options.environment,
    cliHost.path,
  );
}

/**
 * Resolves the full matrix and stages every resource Pi will need.
 *
 * The caller owns the returned cleanup(): the temporary directory holding
 * skills, agents, and the generated MCP config has to outlive this function
 * and be removed once the selected command is done with it.
 */
export async function buildHarnessContext(
  options: HarnessOptions,
  telemetry: HarnessTelemetry = createHarnessTelemetry({
    cwd: options.cwd,
    env: options.environment ?? cliHost.runtime.environment ?? {},
  }),
  initialProfile?: { readonly outcome: InitialProfileOutcome; readonly definition?: AgentProfile },
): Promise<HarnessContext> {
  // A worktree reads its workspace's configuration; resources still come from the checkout.
  const configRoot = options.configRoot ?? options.repoRoot;
  // Everything up to collectResources reads configuration off disk, so a single
  // malformed presets.yaml or profiles.yaml surfaces here as a failed launch
  // with no other record.
  const configured = await telemetry
    .runInSpan(`po_pi.${RESOLVE_CONFIG_PHASE}`, { 'harness.phase': RESOLVE_CONFIG_PHASE }, async () => {
      const presetsConfig = await readPresetsConfig(cliHost.files(), configRoot, BACKGROUND_CONTEXT, {
        path,
        homeDirectory: options.homeDirectory ?? cliHost.homeDirectory,
        environment: options.environment ?? cliHost.runtime.environment ?? {},
      });
      const selectedLayers = resolveLayers(presetsConfig, options.preset);
      const profile =
        initialProfile === undefined
          ? options.profile
            ? await resolveProfileAsync(
                cliHost.files(configRoot),
                configRoot,
                options.profile,
                BACKGROUND_CONTEXT,
                options.homeDirectory ?? cliHost.homeDirectory,
                options.environment,
                path,
              )
            : undefined
          : initialProfile.definition;
      if (
        !(
          await cliHost.hostControlFiles.stat(options.cwd).catch((error: Error & { code?: string }) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          })
        )?.isDirectory()
      ) {
        throw new Error(`Working directory does not exist: ${options.cwd}`);
      }
      const configFiles = cliHost.files(configRoot);
      const effectiveEnvironment = options.environment ?? cliHost.runtime.environment ?? {};
      return {
        presetsConfig,
        selectedLayers,
        profile,
        plugins: await materializePluginEntries(
          await resolvePluginEntriesAsync(
            configFiles,
            configRoot,
            options.domains,
            options.pluginDirectories,
            BACKGROUND_CONTEXT,
            options.homeDirectory ?? cliHost.homeDirectory,
            effectiveEnvironment,
            undefined,
            path,
          ),
          {
            path,
            fs: cliHost.files(),
            spawnExtendedProcess: cliHost.runtime.spawnExtendedProcess,
            invocation: { runExit: Effect.runPromiseExit },
            homeDirectory: options.homeDirectory ?? cliHost.homeDirectory,
            environment: effectiveEnvironment,
          },
        ),
        mcpAllowlist: await resolveMcpAllowlistAsync(
          configFiles,
          configRoot,
          options.domains,
          BACKGROUND_CONTEXT,
          options.homeDirectory ?? cliHost.homeDirectory,
          path,
        ),
        sharedSkills: await resolveSharedSkillsAsync(
          configFiles,
          configRoot,
          options.domains,
          BACKGROUND_CONTEXT,
          options.homeDirectory ?? cliHost.homeDirectory,
          effectiveEnvironment,
          path,
        ),
      };
    })
    .catch(async (error: unknown) => {
      await telemetry.recordError(HARNESS_EVENT.configLoadFailed, error, {
        'harness.phase': RESOLVE_CONFIG_PHASE,
        'harness.preset': options.preset,
        'harness.domain_count': options.domains.length,
      });
      throw error;
    });

  const { presetsConfig, selectedLayers, profile, plugins, mcpAllowlist } = configured;
  const personaDirectory = profile?.persona;
  // A global profile's persona lives beside the global config, not in the repo.
  const personaRoot = profile?.personaRoot ?? configRoot;
  const resources = await telemetry
    .runInSpan(
      `po_pi.${COLLECT_RESOURCES_PHASE}`,
      { 'harness.plugin.count': plugins.length, 'harness.agents': options.agents, 'harness.mcp': options.mcp },
      () =>
        collectResources(options.repoRoot, plugins, {
          path,
          fs: cliHost.files(options.repoRoot),
          environment: options.environment ?? cliHost.runtime.environment ?? {},
          agents: options.agents,
          mcp: options.mcp,
          // Set by a caller that stages into a directory it owns.
          temporaryDirectory: options.resourceDirectory,
          // Per repository, under the global home, so it outlives this process's resources.
          skillCacheDirectory:
            options.resourceDirectory === undefined
              ? path.join(
                  globalPoConfigDirectory(options.homeDirectory ?? cliHost.homeDirectory, undefined, path),
                  'cache',
                  'skills',
                  sha256(path.resolve(options.repoRoot)).slice(0, 32),
                )
              : path.join(options.resourceDirectory, 'cache', 'skills'),
          mcpAllowlist,
          sharedSkills: configured.sharedSkills,
          pluginDataRoot: path.join(
            globalPoConfigDirectory(options.homeDirectory ?? cliHost.homeDirectory, undefined, path),
            'plugin-data',
          ),
          userMcpConfigPath: path.join(
            globalPoConfigDirectory(options.homeDirectory ?? cliHost.homeDirectory, undefined, path),
            PO_USER_MCP_CONFIG_FILE,
          ),
        }),
    )
    .catch(async (error: unknown) => {
      // Conflicting skills, agents, or MCP servers all fail here, and the plugin
      // that caused it is only identifiable from the message.
      await telemetry.recordError(HARNESS_EVENT.resourceCollectionFailed, error, {
        'harness.phase': COLLECT_RESOURCES_PHASE,
        'harness.plugin.count': plugins.length,
      });
      throw error;
    });

  try {
    const defaultThemePath = await writeDefaultThemeFile(
      cliHost.files(resources.temporaryDirectory),
      resources.temporaryDirectory,
      BACKGROUND_CONTEXT,
      path,
      cliHost.hostProcess,
    );
    const environment = { ...(options.environment ?? cliHost.runtime.environment) };
    // The file-backed projection published through the server scope is authoritative.
    // Never let a legacy parent-process projection leak into this Po session.
    delete environment[PO_MCP_SESSION_ENV_VAR];
    const profileEnvironment = applyProfileEnvironment(environment, profile?.env ?? {});

    environment.NX_DAEMON ??= 'false';
    environment.PO_THEME ||= DEFAULT_THEME_NAME;
    environment.CLAUDE_PROJECT_DIR = options.repoRoot;
    environment.CODEX_REPO_ROOT = options.repoRoot;
    environment.ORIGINAL_REPO_PATH ||= options.repoRoot;
    environment.MCP_UI_VIEWER ??= '';

    const personaPrompt =
      profile?.personaPrompt ??
      (personaDirectory
        ? await buildPersonaPromptAsync(
            cliHost.files(personaRoot),
            personaRoot,
            personaDirectory,
            BACKGROUND_CONTEXT,
            path,
            profile?.instructions,
          )
        : undefined);
    let personaFile: string | undefined;
    if (personaPrompt) {
      personaFile = path.join(resources.temporaryDirectory, 'persona.md');
      await cliHost.hostControlFiles.writeFile(personaFile, `${personaPrompt}\n`, { mode: PRIVATE_FILE_MODE });
    }

    // One write, describing the child rather than this process. The state file
    // is the child's authority and the environment is what it projects for the
    // hooks and packages that can only read an environment.
    await createHarnessSessionAsync(
      cliHost.files(resources.temporaryDirectory),
      {
        root: options.repoRoot,
        preset: options.preset,
        temporaryDirectory: resources.temporaryDirectory,
        domains: options.domains,
        layers: selectedLayers,
        profile: profile?.name,
        profileIdentity: profile?.identity,
        profileVoice: profile?.voice,
        profileEnvironment,
        personaFile,
        skillDirectories: resources.skillDirectories,
        agentDirectories: resources.agentDirectories,
        additionalDirectories: options.additionalDirectories,
        childExtensions: [],
        pluginDirectories: options.pluginDirectories,
        agents: options.agents,
        mcp: options.mcp,
        mcpConfigPath: resources.mcpConfigPath,
        mcpProjection: resources.mcpProjection,
        allowProtectedWrites: options.allowProtectedWrites,
      },
      { directory: resources.temporaryDirectory, environment, pid: cliHost.hostProcess.pid },
      BACKGROUND_CONTEXT,
      path,
    );
    if (options.agents) {
      environment.PI_SUBAGENT_EXTRA_AGENT_DIRS = resources.agentDirectories.join(pathDelimiter);
      environment.PI_SUBAGENT_EXTRA_SKILL_DIRS = resources.skillDirectories.join(pathDelimiter);
    }

    return {
      options,
      environment,
      resources,
      plugins,
      profile: profile?.name,
      ...(initialProfile === undefined ? {} : { initialProfileOutcome: initialProfile.outcome }),
      personaDirectory,
      personaRoot,
      personaInstructions: profile?.instructions,
      mcpAllowlist,
      presetsConfig,
      selectedLayers,
      defaultThemePath,
      cleanup: resources.cleanup.bind(resources),
    };
  } catch (error) {
    // Preparation failed after the temp directory existed, so nothing will be
    // handed back to clean it up.
    await telemetry.recordError(HARNESS_EVENT.contextBuildFailed, error, {
      'harness.phase': BUILD_CONTEXT_PHASE,
      'harness.preset': options.preset,
      ...(profile?.name ? { 'harness.profile': profile.name } : {}),
    });
    await resources.cleanup();
    throw error;
  }
}
