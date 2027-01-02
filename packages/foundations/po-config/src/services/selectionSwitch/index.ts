import { getOrThrow, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';

import type { PoHarnessContext, HarnessState } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { type HarnessStoreHost, requireHarnessPaths, updateHarnessStateAsync } from '../harnessStore';
import type { PresetsConfig } from '../presetConfig';
import { type AgentProfile, buildPersonaPromptAsync, replaceProfileEnvironment } from '../profiles';
import { PERSONA_FILE, PERSONA_FILE_MODE, presetPatch, noPersonaFiles, profilePatch, profileSummary } from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export interface SelectionSwitchOptions {
  /** The admitted environment the harness state pointer lives in. Defaults to empty. */
  readonly environment?: Record<string, string | undefined>;
  readonly host?: HarnessStoreHost;
}

/** Applies one preset over a FileSystem; the same patch `applyPreset` writes. */
export async function applyPresetAsync(
  fs: FileSystem,
  config: PresetsConfig,
  preset: string,
  state: PoHarnessContext,
  context: IoContext,
  options: SelectionSwitchOptions & {
    readonly compositionFingerprint?: string;
    readonly childExtensions?: readonly string[];
  } = {},
  path: ConfigPath,
): Promise<HarnessState> {
  const patch = presetPatch(config, preset, state, options.compositionFingerprint, options.childExtensions);
  return updateHarnessStateAsync(fs, patch, options.environment ?? {}, context, path, options.host);
}

/**
 * Persona over a FileSystem: rewrites the assembled prompt file that the persona
 * extension reads, readable by its owner only. Returns false when the
 * directories hold no readable persona.
 */
export async function applyPersonaAsync(
  fs: FileSystem,
  personaDirectory: string,
  state: PoHarnessContext,
  context: IoContext,
  options: SelectionSwitchOptions & {
    readonly personaRoot?: string;
    readonly personaPrompt?: string;
    readonly instructions?: string;
  } = {},
  path: ConfigPath,
): Promise<boolean> {
  const { root, temporaryDirectory } = requireHarnessPaths(state);

  const prompt =
    options.personaPrompt ??
    (await buildPersonaPromptAsync(
      fs,
      options.personaRoot ?? root,
      personaDirectory,
      context,
      path,
      options.instructions,
    ));
  if (!prompt) return false;

  const personaPath = path.join(temporaryDirectory, PERSONA_FILE);
  await writeFileAtomic(fs, personaPath, `${prompt}\n`, context, path);
  if (fs.setMode) getOrThrow(await fs.setMode(personaPath, PERSONA_FILE_MODE, context));
  await updateHarnessStateAsync(
    fs,
    { personaFile: personaPath },
    options.environment ?? {},
    context,
    path,
    options.host,
  );
  return true;
}

/** Profile over a FileSystem: one persona plus the environment defaults it declares. */
export async function applyProfileAsync(
  fs: FileSystem,
  profile: AgentProfile,
  state: PoHarnessContext,
  context: IoContext,
  options: SelectionSwitchOptions = {},
  path: ConfigPath,
): Promise<string> {
  const environment = options.environment ?? {};
  const appliedPersona = await applyPersonaAsync(
    fs,
    profile.persona,
    state,
    context,
    {
      environment,
      personaRoot: profile.personaRoot,
      personaPrompt: profile.personaPrompt,
      instructions: profile.instructions,
      host: options.host,
    },
    path,
  );
  if (!appliedPersona) throw noPersonaFiles(profile);

  const profileEnvironment = replaceProfileEnvironment(environment, state.profileEnvironment, profile.env);
  await updateHarnessStateAsync(
    fs,
    profilePatch(profile, profileEnvironment),
    environment,
    context,
    path,
    options.host,
  );
  return profileSummary(profile);
}
