import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import { isPoHeadlessPromptAdmissionError, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';
import { Check } from 'typebox/value';

import { ProfileSelectionSchema, ProfilePickSchema } from '../../../../../schemas/apiContracts';
import { listLaunchProfiles } from '../../../../../services/launchProfiles';
import { PROFILE_RESOLUTION_TIMEOUT_MS, waitForSources } from '../../../../../services/profileResolution';
import type { ProfileScope, ProfileSources } from '../../../../../services/profileSources/type';
import type { ProfileSessionState } from './profileSession';

type SessionProfileInput = {
  readonly invocation?: typeof PoInvocation.Service;

  readonly agent: PoHeadlessHostService;
  readonly sources: ProfileSources | undefined;
  readonly scope: ProfileScope | undefined;
  readonly signal: AbortSignal;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly homeDirectory?: string;
  readonly state?: ProfileSessionState;
};

const loadFiles = (input: SessionProfileInput) => {
  const { configRoot, repoRoot, configHomeDirectory, configEnvironment, environment } = input.agent.context;
  const profileRoot = configRoot ?? repoRoot;
  const homeDirectory = configHomeDirectory ?? environment.HOME ?? input.homeDirectory;
  const profileEnv = configEnvironment ?? environment;
  if (!homeDirectory) throw new Error('Profile reads require an admitted home directory.');
  return loadProfilesAsync(
    input.fs,
    profileRoot,
    withAbortSignal(input.signal, BACKGROUND_CONTEXT),
    homeDirectory,
    profileEnv,
    input.path,
  );
};

/** Session roots may differ from the workspace launcher's root. Only display data leaves the host. */
export async function listSessionProfiles(input: SessionProfileInput): Promise<Response> {
  let files;
  try {
    files = await loadFiles(input);
    input.signal.throwIfAborted();
  } catch {
    input.signal.throwIfAborted();
    return Response.json({ error: 'Profile configuration is unavailable' }, { status: 500 });
  }
  return Response.json(await listLaunchProfiles({ ...input, files }));
}

/** Accepted switches return the outgoing selection until settlement. */
export async function selectSessionProfile(input: SessionProfileInput, request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid profile selection' }, { status: 400 });
  }
  const pick = new URL(request.url).pathname === '/pick';
  if (!Check(pick ? ProfilePickSchema : ProfileSelectionSchema, body))
    return Response.json({ error: 'Invalid profile selection' }, { status: 400 });

  const { agent, sources, scope, signal } = input;
  const requestId = pick && Check(ProfilePickSchema, body) ? body.requestId : undefined;
  const coordinator = agent.context.session?.settingsSwitch;
  if (pick && !coordinator) return Response.json({ error: 'Switching unavailable' }, { status: 503 });
  const profile = body.profile ?? undefined;
  if (profile !== undefined) {
    let files;
    try {
      files = await loadFiles(input);
      signal.throwIfAborted();
    } catch {
      signal.throwIfAborted();
      return Response.json({ error: 'Profile configuration is unavailable' }, { status: 500 });
    }
    const listed = () =>
      files.some(({ name }) => name === profile) || sources?.list(scope).some(({ name }) => name === profile);
    if (!listed()) {
      const readiness = await waitForSources(sources, scope, signal, PROFILE_RESOLUTION_TIMEOUT_MS, input.invocation);
      if (!listed())
        return readiness === 'done'
          ? Response.json({ error: 'Unknown profile' }, { status: 404 })
          : Response.json({ error: 'Profiles are not ready. Try again.' }, { status: 503 });
    }
  }
  signal.throwIfAborted();
  // None is always applied: a saved name that could not start leaves no profile active, and the pick records the choice.
  if (profile === undefined && agent.context.selection.profile === undefined && input.state !== undefined) {
    input.state.pendingExplicitClear = true;
  }
  if (
    pick ||
    coordinator?.hasActive?.() ||
    profile === undefined ||
    profile !== agent.context.selection.profile ||
    !agent.inspectCapabilities().ready
  ) {
    try {
      let id: string | undefined;
      let admissionResponse: Response | undefined;
      await agent.changeSelection(
        { axis: 'profile', profile },
        {
          atToolBoundary: true,
          ...(agent.context.session?.settingsSwitch
            ? {
                ...(requestId
                  ? {
                      requestId,
                      onAdmission({ id, status, disposition, winners }) {
                        admissionResponse = Response.json({ id, status, disposition, winners });
                      },
                    }
                  : {}),
                onAccepted(admission) {
                  id = admission.id;
                },
                async validate(validationSignal) {
                  if (!profile) return;
                  const files = await loadFiles({ ...input, signal: validationSignal ?? new AbortController().signal });
                  if (
                    !files.some((file) => file.name === profile) &&
                    !sources?.list(scope).some((item) => item.name === profile)
                  )
                    throw new Error('Unknown profile');
                },
              }
            : {}),
        },
      );
      if (pick) return admissionResponse ?? Response.json({ error: 'Switching unavailable' }, { status: 503 });
      if (id) return Response.json({ profile: agent.context.selection.profile ?? null, status: 'accepted', id });
    } catch (error) {
      if (!isPoHeadlessPromptAdmissionError(error)) {
        if (pick) return Response.json({ error: 'Selection is no longer available.' }, { status: 409 });
        throw error instanceof Error ? error : new Error('Profile selection failed.', { cause: error });
      }
      return Response.json(
        { error: 'Profile integration is unavailable. Restore its credential or choose another profile.' },
        { status: 503 },
      );
    }
  }
  return Response.json({ profile: agent.context.selection.profile ?? null });
}
