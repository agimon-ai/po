import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { Clock, Deferred, Effect, Exit, Ref } from 'effect';

import { CoordinatorOpenError } from '../../dataTypes/sessionErrors';
import {
  assertCoordinatorBrief,
  assertCoordinatorStartBudget,
  assertCoordinatorStartScope,
  COORDINATOR_START_WINDOW_MS,
  COORDINATOR_STARTS_PER_HOUR,
} from './policy';
import type {
  CoordinatorSettings,
  CoordinatorResult,
  CoordinatorWorkspace,
  CoordinatorCreateRequest,
  CoordinatorServiceOptions,
  CoordinatorService,
} from './type';

export { COORDINATOR_STARTS_PER_HOUR } from './policy';
const FALLBACK_SLUG = 'workspace';

export type {
  CoordinatorSettings,
  CoordinatorResult,
  CoordinatorAddResult,
  CoordinatorCreateRequest,
  CoordinatorServiceOptions,
  CoordinatorService,
} from './type';

/** Kebab-case from the workspace name, else its folder name. */
export function workspaceSlug(workspace: { readonly name?: string; readonly root: string }): string {
  const source = workspace.name?.trim() || workspace.root.split(/[\\/]/u).filter(Boolean).pop() || '';
  const slug = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return slug || FALLBACK_SLUG;
}

export function createCoordinatorService(options: CoordinatorServiceOptions): CoordinatorService {
  const opening = new Map<string, Deferred.Deferred<CoordinatorResult, CoordinatorOpenError>>();
  const starts = Ref.makeUnsafe(new Map<string, { time: number; attemptId?: string }[]>());

  const homeWorkspace = (): CoordinatorWorkspace | undefined =>
    options.workspaces().find((workspace) => workspace.kind === 'session');

  /** Live sessions first, so a live coordinator's record is never mistaken for a dormant one. Oldest wins. */
  const coordinatorsIn = (workspaceId: string): { sessionId: string; createdAt: string; live: boolean }[] => {
    const liveSessions = options.liveSessions();
    const live = liveSessions
      .filter(
        (session) =>
          session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE && session.workspaceId === workspaceId,
      )
      .map((session) => ({ sessionId: session.id, createdAt: session.createdAt, live: true }));
    const dormant = options
      .records()
      .filter(
        (record) =>
          record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
          record.workspaceId === workspaceId &&
          !liveSessions.some((session) => session.id === record.sessionId),
      )
      .map((record) => ({ sessionId: record.sessionId, createdAt: record.createdAt, live: false }));
    return [...live, ...dormant].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  };

  const oldestCoordinator = (workspaceId: string) => {
    const found = coordinatorsIn(workspaceId);
    if (found.length > 1)
      options.notice(
        `Workspace '${workspaceId}' has ${found.length} coordinators; using the oldest, '${found[0]?.sessionId}'.`,
      );
    return found[0];
  };

  const open = async (target: string, settings?: CoordinatorSettings): Promise<CoordinatorResult> => {
    const workspace = target === 'home' ? homeWorkspace() : options.workspaces().find((entry) => entry.id === target);
    if (target !== 'home') {
      if (workspace === undefined) throw new Error(`Workspace '${target}' not found.`);
      if (workspace.kind === 'session') throw new Error('The home workspace takes the home coordinator.');
      if (!coordinated(workspace)) throw new Error('This workspace cannot have a coordinator.');
    }
    if (workspace?.sandbox !== undefined) throw new Error('This workspace cannot have a coordinator.');
    const existing = workspace === undefined ? undefined : oldestCoordinator(workspace.id);
    if (existing !== undefined) {
      if (!existing.live) {
        const record = options.records().find((entry) => entry.sessionId === existing.sessionId);
        if (record === undefined) throw new Error('The coordinator record disappeared while reviving it.');
        await options.revive(record);
      }
      return { sessionId: existing.sessionId, created: false };
    }
    if (!settings) throw new Error('The coordinator record disappeared while reviving it.');
    const request: CoordinatorCreateRequest = {
      name: settings.name,
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
      selection: { profile: settings.profile },
      ...(settings.model === undefined ? {} : { model: settings.model }),
    };
    const { sessionId } =
      workspace === undefined || target === 'home'
        ? await options.createGeneral(request)
        : await options.createInWorkspace(workspace, request);
    // The persona rides on the record, so the admit path still knows it after a restart.
    const record = options.records().find((entry) => entry.sessionId === sessionId);
    const coordinator = {
      profile: settings.profile,
      name: settings.name,
      ...(settings.model === undefined ? {} : { model: settings.model }),
    };
    if (record === undefined || !(await options.saveRecord({ ...record, coordinator })))
      options.notice(`Coordinator '${sessionId}' persona could not be recorded.`);
    return { sessionId, created: true };
  };

  const ensureCoordinator = (target: string, settings?: CoordinatorSettings): Promise<CoordinatorResult> => {
    let pending = opening.get(target);
    if (!pending) {
      const result = Deferred.makeUnsafe<CoordinatorResult, CoordinatorOpenError>();
      pending = result;
      opening.set(target, result);
      const work = Effect.tryPromise({
        try: () => open(target, settings),
        catch: (cause) => new CoordinatorOpenError({ cause }),
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            opening.delete(target);
            Deferred.doneUnsafe(
              result,
              Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause),
            );
          }),
        ),
      );
      Effect.runFork(work.pipe(Effect.exit));
    }
    return Effect.runPromise(Deferred.await(pending)).catch((error: unknown) => {
      const cause = error instanceof CoordinatorOpenError ? error.cause : error;
      throw cause instanceof Error ? cause : new Error('Coordinator could not open', { cause });
    });
  };

  const workspaceSettings = (workspace: CoordinatorWorkspace, home: CoordinatorSettings): CoordinatorSettings => ({
    profile: home.profile,
    name: `${home.name}-${workspaceSlug(workspace)}`,
    ...(home.model === undefined ? {} : { model: home.model }),
  });

  // Sandboxed workspaces get no coordinator; their sessions live in the sandbox's own records.
  const coordinated = (workspace: CoordinatorWorkspace): boolean =>
    workspace.kind !== 'session' && workspace.available !== false && workspace.sandbox === undefined;

  const homePersona = (): CoordinatorSettings | undefined => {
    const general = homeWorkspace();
    const home = general === undefined ? undefined : oldestCoordinator(general.id);
    return home === undefined
      ? undefined
      : options.records().find((record) => record.sessionId === home.sessionId)?.coordinator;
  };

  const recordPersona = async (sessionId: string, coordinator: CoordinatorSettings | undefined): Promise<void> => {
    const record = options.records().find((entry) => entry.sessionId === sessionId);
    if (record === undefined) return;
    const { coordinator: _dropped, ...rest } = record;
    if (!(await options.saveRecord(coordinator === undefined ? rest : { ...rest, coordinator })))
      options.notice(`Coordinator '${sessionId}' persona could not be recorded.`);
  };

  const demote = async (sessionId: string, assistant = false): Promise<void> => {
    const live = options.liveSessions().find((session) => session.id === sessionId);
    if (live) {
      await options.reopen(sessionId, { assistant: assistant ? (live.bot ?? {}) : null });
      await recordPersona(sessionId, undefined);
      return;
    }
    const record = options.records().find((entry) => entry.sessionId === sessionId);
    if (!record) throw new Error('The session record disappeared.');
    const { sessionProvenance: _role, coordinator: _persona, bot, idleAssistantRevision: _idle, ...rest } = record;
    if (
      !(await options.saveRecord({
        ...rest,
        ...(assistant ? { bot: bot ?? {} } : {}),
        ...(assistant !== (bot !== undefined) ? { botRevision: (record.botRevision ?? 0) + 1 } : {}),
      }))
    )
      throw new Error('The session role could not be saved.');
  };

  // Only the home coordinator. It reaches workspaces without their own coordinator through the communication policy.
  const ensureHome = (settings: CoordinatorSettings): Promise<CoordinatorResult> => ensureCoordinator('home', settings);

  const reserveStart = (
    coordinatorSessionId: string,
    request: Parameters<CoordinatorService['startSession']>[1],
    attemptId?: string,
  ) => {
    const caller = options.liveSessions().find((session) => session.id === coordinatorSessionId);
    if (caller?.sessionProvenance !== COORDINATOR_SESSION_PROVENANCE)
      throw new Error('Only a coordinator can start sessions.');
    const name = request.name.trim();
    const brief = request.brief.trim();
    if (name === '' || brief === '') throw new Error('A started session needs a name and a brief.');
    assertCoordinatorBrief(brief);
    if (
      request.workspaceId !== undefined &&
      (typeof request.workspaceId !== 'string' || request.workspaceId.trim() === '')
    )
      throw new Error('A target workspace ID must be non-empty text.');
    const workspace = options.workspaces().find((entry) => entry.id === (request.workspaceId ?? caller.workspaceId));
    assertCoordinatorStartScope(
      caller.workspaceId,
      homeWorkspace()?.id,
      workspace,
      workspace !== undefined && oldestCoordinator(workspace.id) !== undefined,
    );
    const assertCommit = () => {
      const live = options.liveSessions().find((session) => session.id === coordinatorSessionId);
      const current = options.workspaces().find((entry) => entry.id === workspace?.id);
      if (live?.sessionProvenance !== COORDINATOR_SESSION_PROVENANCE || live.workspaceId !== caller.workspaceId)
        throw new Error('The caller is no longer a coordinator of this workspace.');
      if (current?.root !== workspace?.root) throw new Error('The target workspace moved.');
      assertCoordinatorStartScope(
        live.workspaceId,
        homeWorkspace()?.id,
        current,
        current !== undefined && oldestCoordinator(current.id) !== undefined,
      );
    };
    const at = options.now?.() ?? Effect.runSync(Clock.currentTimeMillis);
    const count = Effect.runSync(
      Ref.modify(starts, (values) => {
        const recent = (values.get(coordinatorSessionId) ?? []).filter(
          ({ time }) => at - time < COORDINATOR_START_WINDOW_MS,
        );
        if (attemptId !== undefined && recent.some((entry) => entry.attemptId === attemptId)) return [0, values];
        if (recent.length < COORDINATOR_STARTS_PER_HOUR)
          values.set(coordinatorSessionId, [
            ...recent,
            { time: at, ...(attemptId === undefined ? {} : { attemptId }) },
          ]);
        return [recent.length, values];
      }),
    );
    assertCoordinatorStartBudget(count);
    return { name, brief, workspace: workspace!, assertCommit };
  };

  return {
    ensureCoordinator,
    ensureHome,
    reserveRemoteStart(coordinatorSessionId, request) {
      return reserveStart(coordinatorSessionId, request, request.attemptId).workspace.id;
    },
    async startSession(coordinatorSessionId, request) {
      const { name, brief, workspace, assertCommit } = reserveStart(coordinatorSessionId, request);
      // No parent link: a parent may close its children, and a coordinator never stops sessions.
      const { sessionId } =
        workspace.kind === 'session'
          ? await options.createGeneral({ name })
          : await options.createInWorkspace(workspace, { name }, assertCommit);
      try {
        // As its goal, the brief keeps the session at work until it is done, not for one turn only.
        // ponytail: a session without Goal reads the brief behind this prefix; the upgrade is a command-only
        // prompt option in the hub.
        const receipt = await options.prompt(sessionId, `/goal -- ${brief}`);
        return { sessionId, goal: (receipt as { handledCommand?: unknown } | undefined)?.handledCommand === true };
      } catch (error) {
        // Creation committed and spent its quota. Report the id so callers do not blindly retry.
        return { sessionId, promptError: error instanceof Error ? error.message : String(error) };
      }
    },
    async add(workspaceId, profile) {
      if (profile !== undefined && (typeof profile !== 'string' || profile.trim() === ''))
        throw new Error('A coordinator profile must be non-empty text.');
      const workspace =
        workspaceId === undefined ? homeWorkspace() : options.workspaces().find((entry) => entry.id === workspaceId);
      if (workspaceId !== undefined) {
        if (workspace === undefined) throw new Error(`Workspace '${workspaceId}' not found.`);
        if (!coordinated(workspace)) throw new Error('This workspace cannot have a coordinator.');
      }
      // Reuse does not need a new persona, even when the default has since disappeared.
      const existing = workspace === undefined ? undefined : oldestCoordinator(workspace.id);
      const inherited = homePersona();
      const selected =
        profile?.trim() ??
        inherited?.profile ??
        (await options.defaultProfile(workspaceId === undefined ? undefined : workspace?.root));
      if (selected === undefined && existing === undefined)
        return { profileRequired: true, error: 'Choose a profile before adding a coordinator.' };
      if (selected === undefined && existing !== undefined) return ensureCoordinator(workspaceId ?? 'home');
      const settings =
        profile !== undefined
          ? { profile: selected!, name: selected! }
          : (inherited ?? { profile: selected ?? '', name: selected ?? '' });
      if (profile !== undefined && existing === undefined)
        await options.validateProfile?.(selected!, workspaceId === undefined ? undefined : workspace);
      return workspaceId === undefined
        ? ensureHome(settings)
        : ensureCoordinator(workspaceId, workspaceSettings(workspace!, settings));
    },
    async setRole(sessionId, coordinator, review, assistant = coordinator) {
      let live = options.liveSessions().find((session) => session.id === sessionId);
      const record = options.records().find((entry) => entry.sessionId === sessionId);
      const current = live ?? (record === undefined ? undefined : { ...record, id: record.sessionId });
      if (review !== undefined) {
        const incumbents = coordinatorsIn(review.workspaceId);
        const expected = new Set(review.coordinatorSessionIds);
        if (
          current?.workspaceId !== review.workspaceId ||
          incumbents.length !== expected.size ||
          incumbents.some(({ sessionId }) => !expected.has(sessionId))
        ) {
          return { conflict: 'The coordinator seat changed. Review the role change again.' };
        }
      }
      if (current?.workspaceId === undefined) throw new Error('Session not found.');
      if (coordinator && !assistant) throw new Error('A coordinator must be an assistant.');
      const incumbent = current.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
      if (incumbent === coordinator && (current.bot !== undefined) === assistant) return;
      if (incumbent && !coordinator) return demote(sessionId, assistant);
      if (current.parentSessionId !== undefined) throw new Error('A nested session cannot become a coordinator.');
      // A worktree, workflow or voice session keeps the role its provenance gives it.
      if (!incumbent && current.sessionProvenance !== undefined)
        throw new Error(`A ${current.sessionProvenance} session cannot become a coordinator.`);
      const workspace = options.workspaces().find((entry) => entry.id === current.workspaceId);
      if (
        workspace === undefined ||
        workspace.sandbox !== undefined ||
        (workspace.kind !== 'session' && !coordinated(workspace))
      )
        throw new Error('This workspace cannot have a coordinator.');
      if (!coordinator) return demote(sessionId, assistant);
      if (live === undefined) {
        await options.revive(record!);
        live = options.liveSessions().find((session) => session.id === sessionId);
      }
      // The session keeps its own persona; one without gets the default.
      const profile = live?.profile?.name ?? (await options.defaultProfile(workspace.root));
      if (
        !live ||
        live.workspaceId !== workspace.id ||
        live.sessionProvenance !== current.sessionProvenance ||
        live.parentSessionId !== undefined
      )
        throw new Error('The session changed while assigning the coordinator.');
      if (incumbent) {
        if (coordinatorsIn(workspace.id).length !== 1) throw new Error('The coordinator seat changed.');
        await options.reopen(sessionId, {
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
          assistant: live.bot ?? {},
        });
        await recordPersona(sessionId, record?.coordinator);
        return;
      }
      const replaced = [];
      try {
        for (const other of coordinatorsIn(workspace.id)) {
          if (other.sessionId === sessionId) continue;
          const saved = options.records().find((entry) => entry.sessionId === other.sessionId);
          if (!saved) throw new Error('The coordinator record disappeared.');
          await demote(other.sessionId);
          replaced.push({ saved, live: other.live });
        }
        await options.reopen(sessionId, {
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
          assistant: live.bot ?? {},
          ...(live.profile === undefined && profile !== undefined ? { profile } : {}),
        });
      } catch (cause) {
        for (const previous of replaced.reverse()) {
          const { saved } = previous;
          if (previous.live) {
            await options.reopen(saved.sessionId, {
              sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
              assistant: saved.bot ?? null,
            });
            await recordPersona(saved.sessionId, saved.coordinator);
          } else if (!(await options.saveRecord(saved)))
            throw new Error('The previous coordinator could not be restored.', { cause });
        }
        throw cause;
      }
      if (profile !== undefined) await recordPersona(sessionId, { profile, name: current.name ?? profile });
      else options.notice(`Coordinator '${sessionId}' has no profile; new workspaces will not copy its persona.`);
    },
  };
}
