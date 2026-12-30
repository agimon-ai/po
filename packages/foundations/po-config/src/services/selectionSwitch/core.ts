import type { PoHarnessContext, HarnessState } from '../../types/config';
import { type PresetsConfig, resolveLayers } from '../presetConfig';
import type { AgentProfile } from '../profiles';

/**
 * Applying a selection axis to harness state.
 *
 * Every axis writes through the harness store and relies on Pi's reload
 * re-executing extension modules, which drops their module-level caches and
 * makes them re-read the environment.
 *
 * These live here rather than in the packages that own the /preset and /profile
 * commands because the synced startup path applies the same switches from its
 * --preset and --profile flags before any command exists to run them.
 * Domains is the exception and stays with its resource staging.
 */

export const PERSONA_FILE = 'persona.md';
export const PERSONA_FILE_MODE = 0o600;

/** The state patch for one preset. */
export function presetPatch(
  config: PresetsConfig,
  preset: string,
  _state: PoHarnessContext,
  compositionFingerprint?: string,
  childExtensions?: readonly string[],
): Partial<HarnessState> {
  const selected = resolveLayers(config, preset);
  return {
    preset,
    layers: selected,
    compositionFingerprint,
    ...(childExtensions ? { childExtensions: [...childExtensions] } : {}),
  };
}

/**
 * Written unconditionally, including as undefined, so switching to a profile
 * that declares nothing clears the previous persona's name, icon, and voice.
 */
export function profilePatch(profile: AgentProfile, profileEnvironment: Record<string, string>): Partial<HarnessState> {
  return {
    profile: profile.name,
    profileEnvironment,
    profileIdentity: profile.identity,
    profileVoice: profile.voice,
  };
}

export function noPersonaFiles(profile: AgentProfile): Error {
  return new Error(`Profile ${profile.name} has no readable persona files`);
}

export function profileSummary(profile: AgentProfile): string {
  const environmentKeys = Object.keys(profile.env).sort();
  const environmentSummary = environmentKeys.length > 0 ? `; env defaults ${environmentKeys.join(', ')}` : '';
  return `Loaded ${profile.name}: persona ${profile.persona}${environmentSummary}.`;
}
