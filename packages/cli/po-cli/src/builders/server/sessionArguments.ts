import type { HeadlessSessionLaunch } from '@agimon-ai/po-core/headlessSessionHost';
import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';
const SESSION_ID_OPTION = '--session-id';
const NAME_OPTION = '--name';
const PROFILE_OPTION = '--profile';
const DOMAINS_OPTION = '--domains';
const NO_DOMAINS_OPTION = '--no-domains';
const MODEL_OPTION = '--model';
const PROVIDER_OPTION = '--provider';
const THINKING_OPTION = '--thinking';
const EFFORT_OPTION = '--effort';
const APPEND_SYSTEM_PROMPT_OPTION = '--append-system-prompt';
// Copies of the cli/matrixOptions flags: builders may not import command handling.
const PRESET_OPTION = '--preset';
const MODE_OPTION = '--mode';
export interface SessionIdentity {
  sessionId: string;
  sessionName: string;
}

/** Settles the direct session identity from explicit arguments or caller defaults, leaving the harness arguments. */
export function resolveSessionIdentity(
  launchArgs: readonly string[],
  fallback: SessionIdentity,
): { args: string[]; identity: SessionIdentity } {
  const args = [...launchArgs];
  const identity = { ...fallback };
  for (const [option, key] of [
    [SESSION_ID_OPTION, 'sessionId'],
    [NAME_OPTION, 'sessionName'],
  ] as const) {
    const index = args.indexOf(option);
    if (index === -1) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith('-')) throw new Error(`${option} requires a value.`);
    identity[key] = value;
    args.splice(index, 2);
  }
  if (!/^[a-zA-Z0-9_-]+$/u.test(identity.sessionId)) throw new Error('Invalid session id.');
  return { args, identity };
}

/** Selection axes a request pins, which later inherited defaults must not replace. */
export type PinnedSelectionAxis = 'preset' | 'domains' | 'profile';

/** What a profile fills in when nothing explicit chose it. Only the first two are selection axes. */
export type ProfileLaunchSetting = 'preset' | 'domains' | 'model' | 'thinking';

/**
 * The harness arguments for a session a package created with explicit settings.
 *
 * Translating to flags keeps one validation path: the same parser that checks
 * a `po --preset ... --model ...` launch checks these. Modes go through `--mode` for that check,
 * and the caller also seeds them into the selection state, so an explicit empty list stays empty.
 */
export function sessionSelectionArgs(
  request: Pick<PoHubSessionCreateRequest, 'selection' | 'model' | 'thinking' | 'appendSystemPrompt'>,
): {
  args: string[];
  pinned: PinnedSelectionAxis[];
} {
  const { selection, model, thinking, appendSystemPrompt } = request;
  const args: string[] = [];
  const pinned: PinnedSelectionAxis[] = [];
  if (selection?.preset !== undefined) {
    args.push(PRESET_OPTION, selection.preset);
    pinned.push('preset');
  }
  if (selection?.profile !== undefined) {
    if (selection.profile !== null) args.push(PROFILE_OPTION, selection.profile);
    pinned.push('profile');
  }
  if (selection?.domains !== undefined) {
    if (selection.domains.length === 0) args.push(NO_DOMAINS_OPTION);
    else args.push(DOMAINS_OPTION, selection.domains.join(','));
    pinned.push('domains');
  }
  if (selection?.modes !== undefined && selection.modes.length > 0) args.push(MODE_OPTION, selection.modes.join(','));
  if (model !== undefined) args.push(MODEL_OPTION, model);
  if (thinking !== undefined) args.push(THINKING_OPTION, thinking);
  if (appendSystemPrompt !== undefined) args.push(APPEND_SYSTEM_PROMPT_OPTION, appendSystemPrompt);
  return { args, pinned };
}

const DOMAIN_OPTION = '--domain';
const APPENDED_PROMPT_SEPARATOR = '\n\n';

/**
 * The session request a launch's own arguments make, for a launch session that runs in a sandbox, where the host
 * builds no harness. The selection axes are those the arguments name, as on the host, with the values the harness
 * parser settled, as are the model, thinking level and appended system prompt.
 */
export function launchSessionRequest(
  launchArgs: readonly string[],
  options: {
    readonly preset: string;
    readonly profile?: string;
    readonly modes?: readonly string[];
    readonly domains: readonly string[];
    readonly launch: HeadlessSessionLaunch;
  },
): Pick<PoHubSessionCreateRequest, 'selection' | 'model' | 'thinking' | 'appendSystemPrompt'> {
  const named = (...flags: string[]): boolean =>
    launchArgs.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  const selection = {
    ...(named(PRESET_OPTION) ? { preset: options.preset } : {}),
    ...(named(PROFILE_OPTION) && options.profile !== undefined ? { profile: options.profile } : {}),
    ...(named(NO_DOMAINS_OPTION)
      ? { domains: [] }
      : named(DOMAINS_OPTION, DOMAIN_OPTION)
        ? { domains: [...options.domains] }
        : {}),
    ...(named(MODE_OPTION) && options.modes !== undefined ? { modes: [...options.modes] } : {}),
  };
  const { provider, model: id, thinking, appendSystemPrompt } = options.launch;
  const model = id !== undefined && provider !== undefined && !id.includes('/') ? `${provider}/${id}` : id;
  return {
    ...(Object.keys(selection).length === 0 ? {} : { selection }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(appendSystemPrompt === undefined || appendSystemPrompt.length === 0
      ? {}
      : { appendSystemPrompt: appendSystemPrompt.join(APPENDED_PROMPT_SEPARATOR) }),
  };
}

const PRESET_ENVIRONMENT = 'PO_PRESET';
const DOMAINS_ENVIRONMENT = 'PO_DOMAINS';

/**
 * The flags that apply a profile's preset, domains, model and thinking level where nothing explicit chose them.
 *
 * A request, a launch flag or an inherited environment value pins an axis, so the profile only fills the
 * rest. The flags go through the same parser as a launch, which settles the unpinned domains from the
 * effective preset (the profile's, when it set one) and the configured fallbacks. An empty profile
 * domain list is a real choice and becomes `--no-domains`. The thinking level is tuned for the profile's model, so a
 * launch that names its own model keeps that model's level.
 */
export function profileSelectionArgs(
  launchArgs: readonly string[],
  environment: Record<string, string | undefined>,
  profile:
    | {
        readonly preset?: string;
        readonly domains?: readonly string[];
        readonly model?: string;
        readonly thinking?: string;
      }
    | undefined,
): { args: string[]; applied: ProfileLaunchSetting[] } {
  const named = (...flags: string[]): boolean =>
    launchArgs.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  const args: string[] = [];
  const applied: ProfileLaunchSetting[] = [];
  if (profile?.preset !== undefined && !named(PRESET_OPTION) && environment[PRESET_ENVIRONMENT] === undefined) {
    args.push(PRESET_OPTION, profile.preset);
    applied.push('preset');
  }
  if (
    profile?.domains !== undefined &&
    !named(DOMAINS_OPTION, DOMAIN_OPTION, NO_DOMAINS_OPTION) &&
    environment[DOMAINS_ENVIRONMENT] === undefined
  ) {
    if (profile.domains.length === 0) args.push(NO_DOMAINS_OPTION);
    else args.push(DOMAINS_OPTION, profile.domains.join(','));
    applied.push('domains');
  }
  if (!named(MODEL_OPTION, PROVIDER_OPTION)) {
    if (profile?.model !== undefined) {
      args.push(MODEL_OPTION, profile.model);
      applied.push('model');
    }
    if (profile?.thinking !== undefined && !named(THINKING_OPTION, EFFORT_OPTION)) {
      args.push(THINKING_OPTION, profile.thinking);
      applied.push('thinking');
    }
  }
  return { args, applied };
}
