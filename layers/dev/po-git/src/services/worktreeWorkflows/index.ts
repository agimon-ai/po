import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  PoWorkflowDefinitionRefSchema,
  type PoWorkflowAdmission,
  type PoWorkflowRunState,
} from '@agimon-ai/po-core/workflow';
import { Cause, Effect, Deferred } from 'effect';
import { Check } from 'typebox/value';

import { PoGitExpectedError } from '../../dataTypes/gitErrors';
import { WorktreeWorkflowError } from '../../dataTypes/worktreeWorkflowErrors';
import type { WorktreeRecord, WorktreeWorkflow, WorktreeWorkflowAttempt } from '../../types/worktreeRegistry';
import { runGitProgram } from '../gitEffect';
import type { GitHostPath } from '../gitHostCapabilities';
import { registryFile } from '../paths';
import { validSparseProfile } from '../worktreeConfig';
import { validRefName } from '../worktreeNaming';
import { createWorktreeRegistry } from '../worktreeRegistry';
import type {
  WorktreeWorkflowStart,
  WorktreeWorkflowStartInput,
  WorktreeWorkflows,
  WorktreeWorkflowsOptions,
} from './type';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

function lexicalBasename(value: string, path?: Pick<GitHostPath, 'basename'>): string {
  if (path) return path.basename(value);
  return (
    value
      .replace(/[\\/]+$/u, '')
      .split(/[\\/]/u)
      .at(-1) ?? ''
  );
}

function lexicalExtname(value: string, path?: Pick<GitHostPath, 'extname'>): string {
  if (path) return path.extname(value);
  const base = lexicalBasename(value);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

function defaultBranch(input: WorktreeWorkflowStartInput, path?: Pick<GitHostPath, 'basename' | 'extname'>): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[.-]+|[.-]+$/gu, '') || 'run';
  const base = lexicalBasename(input.definition.key, path);
  const ext = lexicalExtname(input.definition.key, path);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return `wf/${safe(stem)}/${safe(input.attemptId)}`;
}

function definitionKeyStem(key: string, path?: Pick<GitHostPath, 'basename'>): string {
  const base = lexicalBasename(key, path);
  return base.replace(/(?:\.workflow)?\.ya?ml$/iu, '') || base;
}

function remoteBase(record: Pick<WorktreeRecord, 'baseRef' | 'baseCommit'>) {
  const ref = record.baseRef.replace(/^refs\/remotes\//u, '');
  const slash = ref.indexOf('/');
  if (slash < 1 || !record.baseCommit) return undefined;
  const remote = ref.slice(0, slash);
  const branch = ref.slice(slash + 1);
  return validRefName(remote) && validRefName(branch) ? { remote, branch, sha: record.baseCommit } : undefined;
}

/** One coordinator over the existing admissions/runs services, never a second workflow engine. */
export function createWorktreeWorkflows(options: WorktreeWorkflowsOptions): WorktreeWorkflows {
  if (!options.sessionId.trim()) throw new Error('A workflow launcher session is required.');
  const context = { cwd: options.cwd, sessionId: options.sessionId };
  const watching = new Set<string>();
  const inFlight = new Map<string, { fingerprint: string; promise: Promise<WorktreeWorkflowStart> }>();
  const operation = (signal?: AbortSignal) => ({
    env: options.environment,
    signal: AbortSignal.any([options.signal, ...(signal ? [signal] : [])]),
    ...(options.host ? { host: options.host } : {}),
  });
  const store = async () => {
    const root = await options.git.repositoryRoot(options.cwd);
    if (!root) throw new WorktreeWorkflowError({ code: 'not_started', message: 'A repository checkout is required.' });
    return options.registry
      ? options.registry(root)
      : createWorktreeRegistry(await registryFile(root, options.homeDirectory, options.environment, options.host), {
          invocation: options.invocation,
          host: options.host,
        });
  };
  const mutate = async <T>(fn: (attempts: WorktreeWorkflowAttempt[]) => T | Promise<T>, signal?: AbortSignal) => {
    const registry = await store();
    return registry.transaction(async () => {
      const attempts = await registry.workflowAttempts();
      const result = await fn(attempts);
      await registry.replaceWorkflowAttempts(attempts);
      return result;
    }, operation(signal).signal);
  };
  const update = (attempt: WorktreeWorkflowAttempt, signal?: AbortSignal) =>
    mutate((attempts) => {
      const index = attempts.findIndex(
        (entry) => entry.launcherSessionId === options.sessionId && entry.attemptId === attempt.attemptId,
      );
      if (index < 0 || attempts[index]!.fingerprint !== attempt.fingerprint)
        throw new WorktreeWorkflowError({ code: 'unknown', message: 'The durable workflow intent changed.' });
      attempts[index] = structuredClone(attempt);
    }, signal);
  const ownRecords = async () =>
    (await options.operations.list(context)).filter(
      (record) => record.parentSessionId === options.sessionId && record.workflow,
    );
  const retain = async (record: WorktreeRecord, reason: string) => {
    await options.operations.linkWorkflow(context, record.id, { ...record.workflow!, state: 'retained', reason });
  };
  const settle = async (record: WorktreeRecord, attempt: WorktreeWorkflowAttempt, state: PoWorkflowRunState) => {
    try {
      const admission = attempt.admission;
      if (
        admission?.state !== 'registered' ||
        JSON.stringify(canonical(state.run)) !== JSON.stringify(canonical(admission.run)) ||
        state.run.ownerSessionId !== record.sessionId
      )
        return; // An unrelated/reused run is never cleanup evidence.
      const current = (await ownRecords()).find((entry) => entry.id === record.id);
      if (
        !current ||
        current.sessionId !== record.sessionId ||
        current.path !== record.path ||
        current.status !== 'running' ||
        current.workflow?.state !== 'admitted' ||
        current.workflow?.runId !== state.run.runId ||
        current.workflow.admissionId !== admission.admissionId ||
        current.workflow.attemptId !== attempt.attemptId ||
        current.workflow.fingerprint !== attempt.fingerprint
      )
        return;
      let reason: string | undefined;
      let verifiedHead: string | undefined;
      if (state.stage !== 'completed' || state.outcome !== 'success')
        reason = `The run ended ${state.outcome ?? state.stage}.`;
      else if (
        (await options.git.repositoryRoot(current.path)) !== current.path ||
        (await options.git.currentBranch(current.path)) !== current.branch ||
        // A failed list cannot verify the checkout, so it retains rather than closes.
        !(await options.git.listWorktreePaths(current.repositoryRoot).catch((): string[] => [])).includes(current.path)
      )
        reason = 'The exact linked checkout could not be verified.';
      else if (
        await options.git.dirtyFiles(current.path).then(
          (files) => files.length > 0,
          () => true,
        )
      )
        reason = 'Uncommitted files remain, or git status failed.';
      else {
        const head = await options.git.revision(current.path, 'HEAD', operation());
        verifiedHead = head;
        if (!current.baseCommit) reason = 'The original commit is unknown.';
        else if (head !== current.baseCommit) {
          const base = remoteBase(current);
          if (
            !base ||
            (await options.git.remoteBranchHead(current.path, base.remote, current.branch, operation())) !== head
          )
            reason = 'Delivery of this exact branch HEAD could not be verified.';
        }
      }
      if (options.signal.aborted) return;
      if (reason) {
        await retain(current, reason);
        await update({ ...attempt, state: 'retained' });
      } else {
        // close rechecks the exact workflow link and dirtiness under the canonical lock. It keeps the branch.
        await options.operations.close(context, current.id, false, {
          ...current.workflow,
          sessionId: current.sessionId,
          path: current.path,
          head: verifiedHead!,
        });
        await update({ ...attempt, state: 'closed' });
      }
    } catch (error) {
      options.onError(error, 'settle'); // Failed evidence or cleanup always leaves the checkout available for inspection.
    }
  };
  const watch = (record: WorktreeRecord, attempt: WorktreeWorkflowAttempt) => {
    const admission = attempt.admission;
    if (admission?.state !== 'registered' || watching.has(record.id) || options.signal.aborted) return;
    const runs = options.runs();
    if (!runs) return;
    watching.add(record.id);
    const observe = Effect.gen(function* () {
      const terminal = yield* Deferred.make<PoWorkflowRunState>();
      // Subscribe can replay synchronously. Register cleanup even for that first receipt.
      yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            runs.subscribe(admission.run.runId, (state) => {
              if (
                state.stage === 'running' ||
                JSON.stringify(canonical(state.run)) !== JSON.stringify(canonical(admission.run))
              )
                return;
              Deferred.doneUnsafe(terminal, Effect.succeed(state));
            }),
          catch: (cause) => new Cause.UnknownError(cause),
        }),
        (stop) => Effect.sync(stop),
      );
      const state = yield* Deferred.await(terminal);
      // Settle under the observer's own invocation, not the completed launch request.
      if (!options.signal.aborted) yield* Effect.promise(() => settle(record, attempt, state));
    });
    void runGitProgram(Effect.scoped(observe), options.invocation, options.signal)
      .catch((error: unknown) => {
        if (!options.signal.aborted) options.onError(error, 'settle');
      })
      .finally(() => watching.delete(record.id));
  };
  const link = async (record: WorktreeRecord, attempt: WorktreeWorkflowAttempt, admission: PoWorkflowAdmission) => {
    if (
      admission.attemptId !== attempt.attemptId ||
      (admission.state === 'registered' && admission.run.ownerSessionId !== record.sessionId)
    )
      throw new WorktreeWorkflowError({
        code: 'unknown',
        message: 'The admission does not belong to this checkout session.',
      });
    if (
      (record.workflow?.admissionId && record.workflow.admissionId !== admission.admissionId) ||
      (record.workflow?.runId && (admission.state !== 'registered' || record.workflow.runId !== admission.run.runId)) ||
      (attempt.admission && attempt.admission.admissionId !== admission.admissionId)
    )
      throw new WorktreeWorkflowError({
        code: 'unknown',
        message: 'The recorded workflow admission identity changed. The checkout was kept.',
      });
    if (record.workflow?.state === 'retained' || ['retained', 'closed', 'rejected'].includes(attempt.state)) {
      if (admission.state === 'rejected')
        throw new WorktreeWorkflowError({ code: 'not_started', message: 'This rejected attempt remains retained.' });
      return { worktreeId: record.id, sessionId: record.sessionId, branch: record.branch, admission };
    }
    const linked: WorktreeWorkflow = {
      attemptId: attempt.attemptId,
      fingerprint: attempt.fingerprint,
      state: admission.state === 'rejected' ? 'retained' : 'admitted',
      admissionId: admission.admissionId,
      ...(admission.state === 'registered' ? { runId: admission.run.runId } : {}),
      ...(admission.state === 'rejected' ? { reason: `Admission rejected: ${admission.errors.join('; ')}` } : {}),
    };
    await options.operations.linkWorkflow(context, record.id, linked);
    const updated: WorktreeWorkflowAttempt = {
      ...attempt,
      admission,
      state: admission.state === 'rejected' ? 'rejected' : 'admitted',
      worktreeId: record.id,
      sessionId: record.sessionId,
    };
    await update(updated);
    if (admission.state === 'rejected')
      throw new WorktreeWorkflowError({
        code: 'not_started',
        message: 'The workflow admission was rejected. The checkout was kept.',
      });
    watch({ ...record, workflow: linked }, updated);
    return { worktreeId: record.id, sessionId: record.sessionId, branch: record.branch, admission };
  };
  const start = async (
    input: WorktreeWorkflowStartInput,
    branch: string,
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<WorktreeWorkflowStart> => {
    const admissions = options.admissions();
    if (!admissions)
      throw new WorktreeWorkflowError({ code: 'not_started', message: 'Workflow admissions are unavailable.' });
    // Seed imported workflow records before reserving, preserving the fork's canonical fingerprint vocabulary.
    const records = await ownRecords();
    const legacy = records.find((record) => record.workflow!.attemptId === input.attemptId);
    const { attempt, created } = await mutate((attempts) => {
      let attempt = attempts.find(
        (entry) => entry.launcherSessionId === options.sessionId && entry.attemptId === input.attemptId,
      );
      if (!attempt && legacy) {
        attempt = {
          attemptId: input.attemptId,
          fingerprint: legacy.workflow!.fingerprint,
          launcherSessionId: options.sessionId,
          branch: legacy.branch,
          definition: input.definition,
          createdAt: legacy.createdAt,
          state: 'spawned',
          worktreeId: legacy.id,
          sessionId: legacy.sessionId,
        };
        attempts.push(attempt);
      }
      if (attempt) {
        if (attempt.fingerprint !== fingerprint)
          throw new WorktreeWorkflowError({
            code: 'attempt_conflict',
            message: 'This workflow attempt was started with different arguments.',
          });
        return { attempt: structuredClone(attempt), created: false };
      }
      attempt = {
        attemptId: input.attemptId,
        fingerprint,
        launcherSessionId: options.sessionId,
        branch,
        definition: input.definition,
        createdAt: new Date().toISOString(),
        state: 'reserved',
      };
      attempts.push(attempt);
      return { attempt: structuredClone(attempt), created: true };
    }, signal);
    let record = records.find((entry) => entry.id === attempt.worktreeId) ?? legacy;
    if (!created) {
      if (!record || record.status === 'orphaned') {
        if (attempt.state === 'rejected' && !record)
          throw new WorktreeWorkflowError({
            code: 'not_started',
            message: 'This attempt was rejected before checkout creation. Use a new attempt identity after fixing it.',
          });
        if (attempt.state === 'closed' && attempt.admission && attempt.worktreeId && attempt.sessionId)
          return {
            worktreeId: attempt.worktreeId,
            sessionId: attempt.sessionId,
            branch: attempt.branch,
            admission: attempt.admission,
          };
        throw new WorktreeWorkflowError({
          code: 'unknown',
          message: 'This attempt may have created work. Its checkout is absent or orphaned and will not be recreated.',
        });
      }
      const admission = await admissions.read(input.attemptId);
      if (!admission)
        throw new WorktreeWorkflowError({
          code: 'unknown',
          message: 'This attempt has no authoritative admission outcome. Its checkout was kept.',
        });
      return link(record, attempt, admission);
    }
    let report: Awaited<ReturnType<typeof admissions.validate>>;
    try {
      report = await admissions.validate({
        kind: 'launch',
        definition: input.definition,
        ...(input.overrides ? { overrides: input.overrides } : {}),
      });
    } catch (error) {
      await update({ ...attempt, state: 'rejected' }, signal);
      throw new WorktreeWorkflowError({
        code: 'not_started',
        message: 'Workflow validation failed before checkout creation.',
        cause: error,
      });
    }
    const frozen = input.overrides?.allocation;
    const refusal = report.errors.length
      ? `The workflow is not valid: ${report.errors.map((issue) => issue.message).join('; ')}`
      : report.allocation === undefined
        ? undefined
        : frozen === undefined
          ? 'This role-bound workflow needs an allocation prepared before the checkout, and none was supplied.'
          : JSON.stringify(canonical(report.allocation)) !== JSON.stringify(canonical(frozen))
            ? 'The workflow allocation changed since it was prepared.'
            : undefined;
    if (refusal) {
      await update({ ...attempt, state: 'rejected' }, signal);
      throw new WorktreeWorkflowError({ code: 'not_started', message: refusal });
    }
    // Probed before the checkout exists, so a repository without a remote base leaves no orphan behind.
    const root = await options.git.repositoryRoot(options.cwd);
    const probed = root === undefined ? undefined : await options.git.remoteBaseRef(root);
    if (probed === undefined || !remoteBase({ baseRef: probed, baseCommit: 'probe' })) {
      await update({ ...attempt, state: 'rejected' }, signal);
      throw new WorktreeWorkflowError({
        code: 'not_started',
        message: 'The workflow needs a remote base branch, and this repository has none. No checkout was created.',
      });
    }
    operation(signal).signal.throwIfAborted();
    const sessionName =
      input.overrides?.sessionName?.trim() || report.name?.trim() || definitionKeyStem(input.definition.key);
    try {
      record = await options.operations.spawn(
        context,
        { branch, name: sessionName, ...(input.sparseProfile ? { sparseProfile: input.sparseProfile } : {}) },
        {
          workflow: { attemptId: input.attemptId, fingerprint },
          ...(input.preset ? { preset: input.preset } : {}),
          signal: operation(signal).signal,
        },
      );
      await update({ ...attempt, worktreeId: record.id, sessionId: record.sessionId, state: 'spawned' });
      const base = remoteBase(record);
      if (!base)
        throw new WorktreeWorkflowError({
          code: 'not_started',
          message: 'The workflow base is not a verifiable remote branch. The checkout was kept.',
        });
      const pending = { ...attempt, worktreeId: record.id, sessionId: record.sessionId, state: 'admitting' as const };
      await update(pending);
      const admission = await admissions.launch(input.attemptId, input.definition, {
        ...input.overrides,
        env: {
          ...input.overrides?.env,
          SPARO_BASE_REMOTE: base.remote,
          SPARO_BASE_BRANCH: base.branch,
          SPARO_BASE_SHA: base.sha,
          SPARO_BRANCH: record.branch,
          PO_GIT_BASE_REMOTE: base.remote,
          PO_GIT_BASE_BRANCH: base.branch,
          PO_GIT_BASE_SHA: base.sha,
          PO_GIT_BRANCH: record.branch,
        },
        targetSessionId: record.sessionId,
      });
      return await link(record, pending, admission);
    } catch (error) {
      if (error instanceof WorktreeWorkflowError) throw error;
      throw new WorktreeWorkflowError({
        code: 'unknown',
        message: 'The workflow launch outcome is uncertain. Inspect the saved attempt before retrying.',
        cause: error,
      });
    }
  };
  return {
    start(input, signal) {
      options.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (
        !input ||
        typeof input.attemptId !== 'string' ||
        !input.attemptId.trim() ||
        !Check(PoWorkflowDefinitionRefSchema, input.definition) ||
        input.definition.source !== 'repo' ||
        (input.sparseProfile !== undefined && !validSparseProfile(input.sparseProfile))
      )
        return Promise.reject(
          new WorktreeWorkflowError({
            code: 'not_started',
            message: 'A valid repository workflow and attempt identity are required.',
          }),
        );
      const snapshot = structuredClone(input);
      const branch = snapshot.branch ?? defaultBranch(snapshot);
      if (!validRefName(branch))
        return Promise.reject(
          new WorktreeWorkflowError({ code: 'not_started', message: 'The workflow branch is invalid.' }),
        );
      // `profile`, not sparseProfile, is intentionally retained in this digest for imported fork attempts.
      const fingerprint = sha256(
        JSON.stringify(
          canonical({
            definition: snapshot.definition,
            branch,
            profile: snapshot.sparseProfile,
            preset: snapshot.preset,
            overrides: snapshot.overrides,
          }),
        ),
      );
      const existing = inFlight.get(snapshot.attemptId);
      if (existing)
        return existing.fingerprint === fingerprint
          ? existing.promise
          : Promise.reject(
              new WorktreeWorkflowError({
                code: 'attempt_conflict',
                message: 'This workflow attempt is already starting with different arguments.',
              }),
            );
      const promise = start(snapshot, branch, fingerprint, signal).finally(() => {
        inFlight.delete(snapshot.attemptId);
      });
      inFlight.set(snapshot.attemptId, { fingerprint, promise });
      return promise;
    },
    async reconcile(signal) {
      operation(signal).signal.throwIfAborted();
      const admissions = options.admissions();
      if (!admissions || (await options.git.repositoryRoot(options.cwd)) === undefined) return;
      // Lock timeout precedes entry into the list transaction. Allow one more
      // bounded wait without replaying admission, linking or cleanup.
      const records = await ownRecords().catch((error: unknown) => {
        if (!(error instanceof PoGitExpectedError) || error.code !== 'registry_busy' || !error.retryable) throw error;
        operation(signal).signal.throwIfAborted();
        return ownRecords();
      });
      if (!records.length) return;
      const registry = await store();
      const attempts = await registry.transaction(() => registry.workflowAttempts(), operation(signal).signal);
      for (const attempt of attempts.filter(
        (entry) =>
          entry.launcherSessionId === options.sessionId && !['closed', 'rejected', 'retained'].includes(entry.state),
      )) {
        const record = records.find(
          (entry) => entry.id === attempt.worktreeId || entry.workflow!.attemptId === attempt.attemptId,
        );
        if (!record || record.status === 'orphaned') continue;
        try {
          const admission = await admissions.read(attempt.attemptId);
          if (admission) await link(record, attempt, admission);
        } catch (error) {
          options.onError(error, 'reconcile');
        }
      }
    },
  };
}
