import type { PoHeadlessSelection } from '../exports/headless';
import type { PoAppliedProfileIdentity } from '../exports/hubChannel';
import { profileOwnerKey } from '../schemas/profileIdentity';
import { sha256 } from '../services/runtimeIdentity';
import { ICON_VERSION_LENGTH, parseAvatarIcon } from './headlessHubHelpers';
import type { HeadlessHubRegisterState } from './headlessHubRegisterState';
import type { HeadlessHubState } from './headlessHubState';
import type {
  HeadlessHubSession,
  HeadlessProfileIdentity,
  HeadlessSessionProfile,
  SessionProfileIdentityOutcome,
} from './headlessHubTypes';

export function createHubRegisterProfile(
  hub: HeadlessHubState,
  reg: HeadlessHubRegisterState,
): Pick<
  HeadlessHubRegisterState,
  | 'root'
  | 'applyCompositions'
  | 'commitPresentation'
  | 'resolveIdentity'
  | 'applyOutcome'
  | 'runProfileResolution'
  | 'applySelection'
> {
  const {
    appliedOwnerKeys,
    avatarIcons,
    communicationEndpoints,
    emit,
    options,
    selectedProfileNames,
    sessions,
    workspaces,
  } = hub;
  const { publishCompositions, sandboxed, session } = reg;
  reg.registered = false;
  const root = (): string => (session.workspaceId && workspaces.get(session.workspaceId)?.root) || session.cwd;
  // A forced publish republishes the same preset, as after a new build. Reports whether the content changed.
  const applyCompositions = (force = false): boolean => {
    const preset = reg.selected?.preset;
    const extraLayers = reg.selected?.extraLayers ?? [];
    const key = reg.selected === undefined ? undefined : JSON.stringify([preset, extraLayers]);
    if (!force && key === reg.publishedKey) return false;
    let next: Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>;
    try {
      if (publishCompositions) next = publishCompositions();
      else if (options.publishSessionCompositions && preset !== undefined)
        next = options.publishSessionCompositions(session.id, root(), preset, extraLayers);
      else return false;
    } catch (error) {
      options.onNotice?.(
        `session ${session.id} plugins${preset === undefined ? '' : ` for preset "${preset}"`} could not be published (${error instanceof Error ? error.message : String(error)})`,
      );
      return false;
    }
    reg.publishedKey = key;
    const { webComposition, nativeComposition } = next;
    if (
      JSON.stringify([webComposition, nativeComposition]) ===
      JSON.stringify([reg.current.webComposition, reg.current.nativeComposition])
    )
      return false;
    reg.current = { ...reg.current, webComposition, nativeComposition };
    return true;
  };
  reg.profileApplySeq = 0;

  const commitPresentation = (
    profileName: string | undefined,
    identity: HeadlessProfileIdentity | undefined,
  ): boolean => {
    const parsedIcon = parseAvatarIcon(identity?.icon);
    if (parsedIcon !== undefined) avatarIcons.set(session.id, parsedIcon.dataUrl);
    else avatarIcons.delete(session.id);
    const profile: HeadlessSessionProfile | undefined = profileName
      ? {
          name: profileName,
          ...(identity?.displayName ? { displayName: identity.displayName } : {}),
          ...(parsedIcon !== undefined
            ? {
                iconVersion: sha256(parsedIcon.dataUrl).slice(0, ICON_VERSION_LENGTH),
              }
            : {}),
        }
      : undefined;
    const previous = reg.current.profile;
    if (
      previous?.name === profile?.name &&
      previous?.displayName === profile?.displayName &&
      previous?.iconVersion === profile?.iconVersion
    )
      return false;
    const { profile: _previous, ...rest } = reg.current;
    reg.current = profile === undefined ? rest : { ...rest, profile };
    return true;
  };

  const resolveIdentity = (
    profileName: string,
    mode: 'selection' | 'authoritative-rebind' | 'refresh',
    appliedProfile: PoAppliedProfileIdentity | undefined,
    passCache?: Map<string, unknown>,
  ): SessionProfileIdentityOutcome | Promise<SessionProfileIdentityOutcome> => {
    if (sandboxed) return { kind: 'resolved', identity: {} };
    if (options.resolveSessionProfileIdentity !== undefined) {
      const workspace = session.workspaceId === undefined ? undefined : workspaces.get(session.workspaceId);
      return options.resolveSessionProfileIdentity({
        session: reg.current,
        root: root(),
        ...(workspace === undefined ? {} : { workspace }),
        profile: profileName,
        ...(appliedProfile === undefined ? {} : { appliedProfile }),
        mode,
        ...(passCache === undefined ? {} : { passCache }),
      });
    }
    if (options.resolveProfileIdentity !== undefined) {
      const resolved = options.resolveProfileIdentity(root(), profileName);
      if (resolved instanceof Promise) {
        return resolved.then((identity) => ({ kind: 'resolved' as const, identity: identity ?? {} }));
      }
      return { kind: 'resolved', identity: resolved ?? {} };
    }
    return { kind: 'resolved', identity: {} };
  };

  const applyOutcome = (
    profileName: string,
    mode: 'selection' | 'authoritative-rebind' | 'refresh',
    outcome: SessionProfileIdentityOutcome,
    seq: number,
    passEpoch?: number,
  ): boolean => {
    if (hub.closed || sessions.get(session.id)?.host !== session.host || seq !== reg.profileApplySeq) return false;
    if (passEpoch !== undefined && passEpoch !== hub.refreshEpoch) return false;
    if (profileName !== reg.selectedProfileName) return false;
    if (outcome.kind === 'indeterminate') {
      if (mode === 'refresh') return false;
      return reg.current.profile?.name === profileName ? false : commitPresentation(profileName, undefined);
    }
    if (outcome.kind === 'withdrawn') {
      return commitPresentation(profileName, undefined);
    }
    if (
      (mode === 'refresh' || mode === 'authoritative-rebind') &&
      reg.appliedOwnerKey !== undefined &&
      outcome.identity.ownerKey !== undefined &&
      outcome.identity.ownerKey !== reg.appliedOwnerKey
    ) {
      return false;
    }
    return commitPresentation(profileName, outcome.identity);
  };

  const runProfileResolution = (
    profileName: string,
    mode: 'selection' | 'authoritative-rebind' | 'refresh',
    appliedProfile: PoAppliedProfileIdentity | undefined,
    resolutionOptions?: {
      readonly passEpoch?: number;
      readonly passCache?: Map<string, unknown>;
      readonly emitOnAsync?: boolean;
    },
  ): boolean | Promise<void> => {
    const seq = ++reg.profileApplySeq;
    const emitAsyncChange = (changed: boolean) => {
      if (!changed || !resolutionOptions?.emitOnAsync) return;
      sessions.set(session.id, reg.current);
      if (reg.registered) emit({ kind: 'upsert', session: reg.current });
    };
    const handleError = (error: unknown): boolean => {
      if (hub.closed || sessions.get(session.id)?.host !== session.host || seq !== reg.profileApplySeq) return false;
      if (resolutionOptions?.passEpoch !== undefined && resolutionOptions.passEpoch !== hub.refreshEpoch) return false;
      if (mode === 'refresh') return false;
      options.onNotice?.(
        `session ${session.id} profile "${profileName}" could not be resolved (${error instanceof Error ? error.message : String(error)})`,
      );
      return commitPresentation(profileName, undefined);
    };
    try {
      const result = resolveIdentity(profileName, mode, appliedProfile, resolutionOptions?.passCache);
      if (result instanceof Promise) {
        return result.then(
          (outcome) => {
            emitAsyncChange(applyOutcome(profileName, mode, outcome, seq, resolutionOptions?.passEpoch));
          },
          (error: unknown) => {
            emitAsyncChange(handleError(error));
          },
        );
      }
      return applyOutcome(profileName, mode, result, seq, resolutionOptions?.passEpoch);
    } catch (error) {
      return handleError(error);
    }
  };

  const applySelection = (selection: PoHeadlessSelection): void => {
    if (hub.closed || sessions.get(session.id)?.host !== session.host) return;
    reg.selected = {
      preset: selection.preset,
      ...(selection.extraLayers ? { extraLayers: selection.extraLayers } : {}),
    };
    const compositionsChanged = applyCompositions();
    let profileChanged = false;
    if (selection.profile !== reg.selectedProfileName) {
      reg.selectedProfileName = selection.profile;
      selectedProfileNames.set(session.id, reg.selectedProfileName);
      if (reg.selectedProfileName === undefined) {
        reg.profileApplySeq += 1;
        reg.appliedOwnerKey = undefined;
        appliedOwnerKeys.set(session.id, undefined);
        profileChanged = commitPresentation(undefined, undefined);
      } else {
        const knownPeerIdentity = communicationEndpoints.get(session.id)?.profile?.identity;
        if (knownPeerIdentity !== undefined && knownPeerIdentity.name === reg.selectedProfileName) {
          reg.appliedOwnerKey = profileOwnerKey(knownPeerIdentity);
          appliedOwnerKeys.set(session.id, reg.appliedOwnerKey);
          const result = runProfileResolution(reg.selectedProfileName, 'authoritative-rebind', knownPeerIdentity, {
            emitOnAsync: true,
          });
          profileChanged =
            typeof result === 'boolean' ? result : commitPresentation(reg.selectedProfileName, undefined);
        } else {
          reg.appliedOwnerKey = undefined;
          appliedOwnerKeys.set(session.id, undefined);
          const result = runProfileResolution(reg.selectedProfileName, 'selection', undefined, { emitOnAsync: true });
          profileChanged =
            typeof result === 'boolean' ? result : commitPresentation(reg.selectedProfileName, undefined);
        }
      }
    }
    if (!compositionsChanged && !profileChanged) return;
    sessions.set(session.id, reg.current);
    if (reg.registered) emit({ kind: 'upsert', session: reg.current });
  };

  return {
    root,
    applyCompositions,
    commitPresentation,
    resolveIdentity,
    applyOutcome,
    runProfileResolution,
    applySelection,
  };
}
