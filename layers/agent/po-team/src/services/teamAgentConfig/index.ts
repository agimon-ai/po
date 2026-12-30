import type { PoConfigContext } from '@agimon-ai/po-config';
import { readPresetsConfig, readPackageConfigurations } from '@agimon-ai/po-config/presets';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import { PO_TEAM_PACKAGE } from '../../schemas/team/packageConfig';
import { createTeamCatalog } from '../workspaceEngine';
export const PO_TEAM_AGENT_CONFIG_SERVICE = 'po/team-agent-config';

export interface TeamAgentConfig {
  readonly models?: readonly string[];
  readonly thinking?: string;
  readonly excludeTools?: readonly string[];
  readonly planningSubagents?: { readonly model?: string; readonly thinking?: string };
  readonly path?: string;
  readonly defaults?: PoConfigContext['settings']['subagents'];
}

/** The session's Team agent policy, published by the Team root. */
export const PO_TEAM_AGENT_CONFIG_CONTRACT = defineServiceContract<TeamAgentConfigService>()('po/team-agent-config', {
  scope: 'session',
  projectionOf: 'po/team-catalog-engine',
  description: 'Session-local Team agent policy: ordered models, thinking level and excluded tools for subagents.',
});

/** Session-local Team policy, loaded once for each injected config snapshot. */
export class TeamAgentConfigService {
  private snapshot?: () => PoConfigContext;
  private readonly loads = new WeakMap<PoConfigContext, Promise<TeamAgentConfig>>();

  constructor(
    private readonly io: {
      fs: FileSystem;
      path: Path.Path;
      environment: Readonly<Record<string, string | undefined>>;
      homeDirectory: string;
    },
    private readonly catalog = createTeamCatalog(),
  ) {}

  bind(snapshot: () => PoConfigContext): () => void {
    this.snapshot = snapshot;
    return () => {
      if (this.snapshot === snapshot) this.snapshot = undefined;
    };
  }

  current(): Promise<TeamAgentConfig> {
    if (!this.snapshot) {
      return Promise.reject(
        new PoTeamExpectedError({
          code: 'runtime_unavailable',
          detail: 'Team agent configuration is not loaded yet.',
          retryable: true,
          recovery: 'Retry after the session configuration is ready.',
        }),
      );
    }
    const snapshot = this.snapshot();
    const cached = this.loads.get(snapshot);
    if (cached) return cached;
    const load = this.load(snapshot).catch((error: unknown) => {
      this.loads.delete(snapshot);
      throw error;
    });
    this.loads.set(snapshot, load);
    return load;
  }

  currentOrUndefined(): Promise<TeamAgentConfig | undefined> {
    return this.snapshot ? this.current() : Promise.resolve(undefined);
  }

  private async load(snapshot: PoConfigContext): Promise<TeamAgentConfig> {
    const { fs, path, homeDirectory, environment } = this.io;
    const defaults = snapshot.settings.subagents;
    const root = snapshot.harness.root;
    const presetsConfig = root
      ? await readPresetsConfig(fs, root, BACKGROUND_CONTEXT, { path, homeDirectory, environment })
      : undefined;
    const configurations = presetsConfig
      ? await readPackageConfigurations(
          fs,
          presetsConfig,
          [...snapshot.harness.layers],
          PO_TEAM_PACKAGE,
          BACKGROUND_CONTEXT,
          path,
        )
      : [];
    const { configuredModels, hasPackage, ...prepared } = this.catalog.prepare(configurations, defaults);
    return {
      ...prepared,
      planningSubagents: snapshot.settings.modes?.planning?.subagents,
      ...(defaults ? { defaults } : {}),
      ...(configuredModels
        ? { path: 'config.yaml' }
        : hasPackage
          ? {
              path: configurations.at(-1)?.filePath ?? path.join(root!, '.po', 'presets.yaml'),
            }
          : {}),
    };
  }
}
