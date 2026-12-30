import {
  globalPoConfigDirectory,
  globalPoConfigPath,
  readPoConfig,
  readPoConfigLayers,
  repositoryPoConfigPath,
} from '@agimon-ai/po-config/config';
import { writePoConfigValuesAsync } from '@agimon-ai/po-config/configWriter';
import type { ModelSettingsStore } from '@agimon-ai/po-core/modelGateway';
import { PO_HOME_ENV } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem, type PoModelSettings } from '@agimon-ai/po-core/platform';
import { PO_MODEL_TIER_NAMES, type PoModelTiers } from '@agimon-ai/po-provider';

import { cliHost } from '../../bin/hostBootstrap';
/**
 * The host's Po-owned model defaults, pins and provider packages, kept in its `config.yaml`.
 *
 * A Po home moved by `PO_HOME` (a dev, test or staging environment) inherits each field it leaves unset from
 * `~/.po/config.yaml`, so an environment starts with the person's providers and models. Writes stay in the
 * environment's own home and override the inherited value there.
 */
export function createConfigModelSettings(options: {
  files: FileSystem;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
}): ModelSettingsStore {
  const { files, homeDirectory, environment } = options;
  const writeEdits = (edits: readonly ModelEdit[]) =>
    writePoConfigValuesAsync(
      files,
      globalPoConfigPath(homeDirectory, environment, cliHost.path),
      edits,
      BACKGROUND_CONTEXT,
      { path: cliHost.path, scope: 'host' },
    );
  const write = (key: string, value: string | readonly string[] | undefined) =>
    writeEdits([{ keyPath: ['models', key], ...(value === undefined ? {} : { value }) }]);
  const writeTiers = (tiers: PoModelTiers) => writeEdits(tierEdits(tiers));
  // The Po home as the repository root: only the host layer applies, as for `server.watchPackages`.
  const readHome = (home: Readonly<Record<string, string | undefined>>) =>
    readPoConfig(files, globalPoConfigDirectory(homeDirectory, home, cliHost.path), BACKGROUND_CONTEXT, {
      path: cliHost.path,
      homeDirectory,
      environment: home,
    });
  const personal = { ...environment, [PO_HOME_ENV]: undefined };
  return {
    async read() {
      const own = await readHome(environment);
      const inherited =
        globalPoConfigDirectory(homeDirectory, personal, cliHost.path) ===
        globalPoConfigDirectory(homeDirectory, environment, cliHost.path)
          ? undefined
          : await readHome(personal);
      const models = { ...inherited?.models, ...own.models };
      const packages = own.providers?.packages ?? inherited?.providers?.packages;
      return {
        ...(models.default === undefined ? {} : { default: models.default }),
        ...(models.defaultTier === undefined ? {} : { defaultTier: models.defaultTier }),
        ...(models.thinking === undefined ? {} : { thinking: models.thinking }),
        ...(models.pinned === undefined ? {} : { pinned: models.pinned }),
        ...(models.tiers === undefined ? {} : { tiers: models.tiers }),
        ...(packages === undefined ? {} : { packages }),
      };
    },
    writeDefault: (reference) => write('default', reference),
    writePinned: (references) => write('pinned', references.length === 0 ? undefined : [...references]),
    writeThinking: (level) => write('thinking', level),
    writeTiers,
    writeDefaultTier: (tier) => write('defaultTier', tier),
  };
}

type ModelEdit = { keyPath: readonly string[]; value?: string | readonly string[] };

// config.yaml writes scalars and lists, so each tier is replaced as its own keys; an empty tier is removed.
function tierEdits(tiers: PoModelTiers): ModelEdit[] {
  return [
    { keyPath: ['models', 'tiers'] },
    ...PO_MODEL_TIER_NAMES.flatMap((tier) => {
      const entry = tiers[tier];
      if (!entry || (entry.models.length === 0 && entry.thinking === undefined)) return [];
      return [
        { keyPath: ['models', 'tiers', tier, 'models'], value: [...entry.models] },
        ...(entry.thinking === undefined
          ? []
          : [{ keyPath: ['models', 'tiers', tier, 'thinking'], value: entry.thinking }]),
      ];
    }),
  ];
}

/** The model fields a workspace can set over the host's, as Settings names them. */
export const WORKSPACE_MODEL_FIELDS = ['default', 'defaultTier', 'thinking', 'pinned', 'tiers'] as const;
export type WorkspaceModelField = (typeof WORKSPACE_MODEL_FIELDS)[number];

/** A workspace's model settings: the host's, with the fields its repository `config.yaml` sets laid over them. */
export interface WorkspaceModelSettingsStore extends ModelSettingsStore {
  /** The fields this workspace sets itself; every other field follows the host. */
  overrides(): Promise<readonly WorkspaceModelField[]>;
  /** Drop every workspace model field, so the workspace follows the host again. */
  clear(): Promise<void>;
}

/**
 * One workspace's model settings. Reads lay the repository layer's `models` over the host store, per field and
 * per tier, as `readPoConfig` merges them; writes land in the repository `.po/config.yaml` only, so the host and
 * other workspaces keep theirs.
 */
export function createWorkspaceModelSettings(options: {
  files: FileSystem;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  workspaceRoot: string;
  host: ModelSettingsStore;
}): WorkspaceModelSettingsStore {
  const { files, homeDirectory, environment, workspaceRoot, host } = options;
  const writeEdits = (edits: readonly ModelEdit[]) =>
    writePoConfigValuesAsync(
      files,
      repositoryPoConfigPath(workspaceRoot, environment, cliHost.path),
      edits,
      BACKGROUND_CONTEXT,
      { path: cliHost.path, scope: 'repository' },
    );
  const write = (key: string, value: string | readonly string[] | undefined) =>
    writeEdits([{ keyPath: ['models', key], ...(value === undefined ? {} : { value }) }]);
  const layers = () =>
    readPoConfigLayers(files, workspaceRoot, BACKGROUND_CONTEXT, { path: cliHost.path, homeDirectory, environment });
  const setByWorkspace = (keys: readonly string[], prefix: string) =>
    keys.some((key) => key === prefix || key.startsWith(`${prefix}.`));
  const overrides = async (): Promise<readonly WorkspaceModelField[]> => {
    const keys = (await layers()).repositoryFile.keys;
    return WORKSPACE_MODEL_FIELDS.filter((field) => setByWorkspace(keys, `models.${field}`));
  };
  return {
    async read() {
      const [own, current] = await Promise.all([host.read(), layers()]);
      const keys = current.repositoryFile.keys;
      const models = current.effective.models;
      const merged: { -readonly [K in keyof PoModelSettings]: PoModelSettings[K] } = { ...own };
      if (setByWorkspace(keys, 'models.default')) merged.default = models?.default;
      if (setByWorkspace(keys, 'models.defaultTier')) merged.defaultTier = models?.defaultTier;
      if (setByWorkspace(keys, 'models.thinking')) merged.thinking = models?.thinking;
      if (setByWorkspace(keys, 'models.pinned')) merged.pinned = models?.pinned;
      const tiers = PO_MODEL_TIER_NAMES.filter((tier) => setByWorkspace(keys, `models.tiers.${tier}`));
      if (tiers.length > 0)
        merged.tiers = {
          ...own.tiers,
          ...Object.fromEntries(tiers.flatMap((tier) => (models?.tiers?.[tier] ? [[tier, models.tiers[tier]]] : []))),
        };
      return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as PoModelSettings;
    },
    writeDefault: (reference) => write('default', reference),
    writePinned: (references) => write('pinned', [...references]),
    writeThinking: (level) => write('thinking', level),
    writeTiers: (tiers) => writeEdits(tierEdits(tiers)),
    writeDefaultTier: (tier) => write('defaultTier', tier),
    overrides,
    clear: () => writeEdits(WORKSPACE_MODEL_FIELDS.map((field) => ({ keyPath: ['models', field] }))),
  };
}
