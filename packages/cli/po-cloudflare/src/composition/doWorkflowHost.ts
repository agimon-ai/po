import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { PO_FILE_LIMITS } from '@agimon-ai/po-contract/env';
import { parsePoSessionStarter, type PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { DirectHarnessRuntimeOptions } from '@agimon-ai/po-core/server';
import type { OrgProfilePin } from '@agimon-ai/po-profile';

import type { StepExecution, WorkflowDurableHost, WorkflowHost, WorkflowHostOwner } from '../../workerBindings';
import {
  DO_HOME,
  DO_MAX_FILE_BYTES,
  DoFileSystem,
  needsSpill,
  writeFileEntry,
  type DoFileStorage,
  type FileStore,
} from './doFileSystem';
import { durableObjectPath } from './durableObjectPath';
import type { SessionBlobs } from './sessionBlobs';
import { EDGE_DEFAULT_PRESET } from './workflowSessionSelection';

const OWNER_TABLE = 'po_workflow_owner';
const INTERRUPTED_STEP = 'This step may have executed before the host restarted. Recovery requires confirmation.';
const LAUNCH_AUTHORITY_TABLE = 'po_workflow_launch_authority';
const WORKFLOW_CHILD_PINS = 'po_workflow_child_pins';
const WORKFLOW_APPROVAL_HANDOFFS = 'po_workflow_approval_handoffs';
export const ORG_PROFILE_CHILD_UNAVAILABLE = 'Pinned organization profile inheritance is unavailable.';

export function readWorkflowLaunchAuthority({ sql }: DoFileStorage, runId: string) {
  if (!tableExists({ sql }, LAUNCH_AUTHORITY_TABLE)) return undefined;
  const row = sql.exec(`SELECT * FROM ${LAUNCH_AUTHORITY_TABLE} WHERE run_id = ?`, runId).toArray()[0];
  return typeof row?.member === 'string' && typeof row.pin === 'string'
    ? {
        member: row.member,
        pin: row.pin,
        fingerprint: typeof row.fingerprint === 'string' ? row.fingerprint : undefined,
      }
    : undefined;
}

function tableExists({ sql }: Pick<DoFileStorage, 'sql'>, table: string): boolean {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
}

function readChildPin(storage: DoFileStorage, childId: string) {
  return tableExists(storage, WORKFLOW_CHILD_PINS)
    ? storage.sql
        .exec(`SELECT run_id, step_key, pin FROM ${WORKFLOW_CHILD_PINS} WHERE child_id = ?`, childId)
        .toArray()[0]
    : undefined;
}

function readApprovalHandoff(storage: DoFileStorage, key: 'run_id' | 'child_id', value: string) {
  return tableExists(storage, WORKFLOW_APPROVAL_HANDOFFS)
    ? storage.sql
        .exec(
          `SELECT run_id, previous_run_id, child_id, approval_id FROM ${WORKFLOW_APPROVAL_HANDOFFS} WHERE ${key} = ?`,
          value,
        )
        .toArray()[0]
    : undefined;
}
/** Only the owning session host can prepare or commit a named workflow authority handoff. */
export function bindDoWorkflowAuthority(
  storage: DoFileStorage,
  sessionId: string,
  org: string,
  profile: string,
  assertOwnership: () => void,
  admit: (member: PoSessionStarter) => Promise<OrgProfilePin | undefined>,
): Required<Pick<WorkflowDurableHost, 'registerLaunchAuthority' | 'prepareRecoveryAuthority'>> {
  const admitMember = async (member: PoSessionStarter) => {
    assertOwnership();
    const pin = await admit(member);
    assertOwnership();
    if (pin?.ref.scope !== 'org' || pin.ref.id !== profile) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
    return pin;
  };
  const insert = (runId: string, row: { member: string; pin: string }, fingerprint: string) => {
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${LAUNCH_AUTHORITY_TABLE} (run_id TEXT PRIMARY KEY, member TEXT NOT NULL, pin TEXT NOT NULL, fingerprint TEXT)`,
    );
    if (
      !storage.sql
        .exec(`PRAGMA table_info(${LAUNCH_AUTHORITY_TABLE})`)
        .toArray()
        .some(({ name }) => name === 'fingerprint')
    )
      storage.sql.exec(`ALTER TABLE ${LAUNCH_AUTHORITY_TABLE} ADD COLUMN fingerprint TEXT`);
    storage.sql.exec(
      `INSERT INTO ${LAUNCH_AUTHORITY_TABLE} (run_id, member, pin, fingerprint) VALUES (?, ?, ?, ?)`,
      runId,
      row.member,
      row.pin,
      fingerprint,
    );
  };
  return {
    async registerLaunchAuthority(runId, launcher, member, fingerprint) {
      if (launcher !== sessionId || member?.org !== org)
        throw new Error('A pinned profile workflow requires a verified enabling member.');
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
      const pin = await admitMember(member);
      storage.transactionSync(() => {
        assertOwnership();
        insert(runId, { member: JSON.stringify(member), pin: JSON.stringify(pin) }, fingerprint);
      });
    },
    async prepareRecoveryAuthority(previousRunId, launcher, fingerprint, parked) {
      if (launcher !== sessionId) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
      assertOwnership();
      const row = readWorkflowLaunchAuthority(storage, previousRunId);
      if (!row || row.fingerprint === undefined || row.fingerprint !== fingerprint)
        throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
      const member = parsePoSessionStarter(JSON.parse(row.member) as unknown);
      const pin = JSON.parse(row.pin) as OrgProfilePin | null;
      if (
        member?.org !== org ||
        pin?.ref?.scope !== 'org' ||
        pin.ref.id !== profile ||
        !Number.isSafeInteger(pin.version) ||
        pin.version < 1 ||
        typeof pin.personaPrompt !== 'string' ||
        !pin.personaPrompt
      )
        throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
      const waiting = parked?.entries[0];
      const stepKey = parked && waiting && JSON.stringify([parked.job, waiting.stepName, parked.matrixIndex]);
      const approvalId = waiting?.approvalIds[0];
      if (
        parked &&
        (parked.parkedRunId !== previousRunId ||
          parked.entries.length !== 1 ||
          waiting?.approvalIds.length !== 1 ||
          !approvalId)
      )
        throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
      const assertBinding = () => {
        assertOwnership();
        const current = readWorkflowLaunchAuthority(storage, previousRunId);
        if (current?.member !== row.member || current.pin !== row.pin || current.fingerprint !== fingerprint)
          throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
        if (waiting) {
          const child = readChildPin(storage, waiting.sessionId);
          if (
            child?.run_id !== previousRunId ||
            child.step_key !== stepKey ||
            child.pin !== row.pin ||
            readApprovalHandoff(storage, 'child_id', waiting.sessionId)
          )
            throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
        }
      };
      await admitMember(member);
      assertBinding();
      return async (runId, successorFingerprint) => {
        if (successorFingerprint !== fingerprint) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
        // Recheck current admission at publication, but never take a new persona from that read.
        assertBinding();
        await admitMember(member);
        storage.transactionSync(() => {
          assertBinding();
          insert(runId, row, fingerprint);
          if (waiting && approvalId) {
            // A parked child can be handed off once. Do not rewrite the predecessor's child grant.
            storage.sql.exec(
              `CREATE TABLE IF NOT EXISTS ${WORKFLOW_APPROVAL_HANDOFFS} (run_id TEXT PRIMARY KEY, previous_run_id TEXT NOT NULL, child_id TEXT NOT NULL UNIQUE, approval_id TEXT NOT NULL)`,
            );
            storage.sql.exec(
              `INSERT INTO ${WORKFLOW_APPROVAL_HANDOFFS} VALUES (?, ?, ?, ?)`,
              runId,
              previousRunId,
              waiting.sessionId,
              approvalId,
            );
          }
        });
      };
    },
  };
}

/** Use the registered run's pin for a step; today's parent pin is only an admission check. */
export async function bindDoWorkflowStepAuthority(
  storage: DoFileStorage,
  request: { org: string; profile: string; runId: string; childId: string; stepKey: string; reopen: boolean },
  assertLive: () => void,
  admit: (member: PoSessionStarter) => Promise<OrgProfilePin | undefined>,
) {
  const { org, profile, runId, childId, stepKey, reopen } = request;
  const { sql } = storage;
  const row = readWorkflowLaunchAuthority(storage, runId);
  if (!row) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
  const member = parsePoSessionStarter(JSON.parse(row.member) as unknown);
  if (!member || member.org !== org) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
  const recovery = readApprovalHandoff(storage, 'run_id', runId);
  const handoff = recovery?.child_id === childId ? recovery : undefined;
  if (recovery) {
    if (
      typeof recovery.child_id !== 'string' ||
      typeof recovery.approval_id !== 'string' ||
      typeof recovery.previous_run_id !== 'string'
    )
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
    const parked = readChildPin(storage, recovery.child_id);
    if (parked?.run_id !== recovery.previous_run_id || parked.pin !== row.pin || typeof parked.step_key !== 'string')
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
    // Only the parked step is tied to the predecessor's child. Later steps use the successor's launch grant.
    if (handoff ? !reopen || stepKey !== parked.step_key : stepKey === parked.step_key)
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
  }
  const assertChild = () => {
    const saved = readChildPin(storage, childId);
    if (saved?.run_id !== (handoff?.previous_run_id ?? runId) || saved?.step_key !== stepKey || saved.pin !== row.pin)
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
    const current = readApprovalHandoff(storage, 'child_id', childId);
    if (
      handoff
        ? current?.run_id !== runId ||
          current.previous_run_id !== handoff.previous_run_id ||
          current.approval_id !== handoff.approval_id
        : current !== undefined
    )
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
  };
  let committed = reopen;
  if (committed) assertChild();
  const pin = JSON.parse(row.pin) as OrgProfilePin | null;
  if (
    pin?.ref?.scope !== 'org' ||
    pin.ref.id !== profile ||
    !Number.isSafeInteger(pin.version) ||
    pin.version < 1 ||
    typeof pin.personaPrompt !== 'string' ||
    !pin.personaPrompt
  )
    throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
  const assertAuthority = () => {
    assertLive();
    const current = readWorkflowLaunchAuthority(storage, runId);
    if (current?.member !== row.member || current.pin !== row.pin || current.fingerprint !== row.fingerprint)
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
    if (committed) assertChild();
  };
  const verify = async () => {
    assertAuthority();
    const admitted = await admit(member);
    assertAuthority();
    if (admitted?.ref.scope !== 'org' || admitted.ref.id !== profile) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
  };
  await verify();
  const actor = { kind: 'member' as const, issuer: member.issuer, subject: member.subject };
  const operationModelPrompt: NonNullable<DirectHarnessRuntimeOptions['operationModelPrompt']> = async (
    actors,
    context,
    expectedVersion,
  ) => {
    if (
      actors.length === 0 ||
      (expectedVersion !== undefined && expectedVersion !== pin.version) ||
      actors.some(
        (placed) => placed.kind !== 'member' || placed.issuer !== actor.issuer || placed.subject !== actor.subject,
      )
    )
      throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
    await verify();
    context.abortSignal?.throwIfAborted();
    return { version: pin.version, content: pin.personaPrompt };
  };
  return {
    pin,
    actor,
    verify,
    verifyApproval(id: string) {
      if (!committed || (handoff && id !== handoff.approval_id)) throw new Error(ORG_PROFILE_CHILD_UNAVAILABLE);
      return verify();
    },
    operationModelPrompt,
    commit() {
      if (reopen) return;
      storage.transactionSync(() => {
        assertAuthority();
        sql.exec(
          `CREATE TABLE IF NOT EXISTS ${WORKFLOW_CHILD_PINS} (child_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_key TEXT NOT NULL, pin TEXT NOT NULL)`,
        );
        sql.exec(`INSERT INTO ${WORKFLOW_CHILD_PINS} VALUES (?, ?, ?, ?)`, childId, runId, stepKey, row.pin);
      });
      committed = true;
    },
  };
}

/** One activation owns all workflow claims. A replacement activation fences every older callback. */
export function createDoWorkflowHost(storage: DoFileStorage, files: FileStore, blobs?: SessionBlobs): WorkflowHost {
  storage.sql.exec(
    `CREATE TABLE IF NOT EXISTS ${OWNER_TABLE} (id INTEGER PRIMARY KEY, token TEXT NOT NULL, generation INTEGER NOT NULL)`,
  );
  storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS po_workflow_locks (path TEXT PRIMARY KEY, token TEXT NOT NULL, generation INTEGER NOT NULL, acquisition TEXT NOT NULL)',
  );
  storage.sql.exec(
    'CREATE TABLE IF NOT EXISTS po_workflow_attempts (run_key TEXT NOT NULL, step_key TEXT NOT NULL, result TEXT, ref TEXT, PRIMARY KEY (run_key, step_key))',
  );
  storage.sql.exec(
    'CREATE INDEX IF NOT EXISTS po_workflow_attempts_pending ON po_workflow_attempts(run_key) WHERE result IS NULL',
  );
  const owner = storage.transactionSync(() => {
    const previous = storage.sql.exec(`SELECT generation FROM ${OWNER_TABLE} WHERE id = 1`).toArray()[0];
    const next = { token: crypto.randomUUID(), generation: Number(previous?.generation ?? 0) + 1 };
    storage.sql.exec(`INSERT OR REPLACE INTO ${OWNER_TABLE} VALUES (1, ?, ?)`, next.token, next.generation);
    return next;
  });
  const isOwnerAlive = (candidate: WorkflowHostOwner) => {
    const current = storage.sql.exec(`SELECT token, generation FROM ${OWNER_TABLE} WHERE id = 1`).toArray()[0];
    return current?.token === candidate.token && current.generation === candidate.generation;
  };
  const assertOwnership = () => {
    if (!isOwnerAlive(owner)) throw new Error('Workflow host ownership changed.');
  };
  const sqlitePath = (target: string) => {
    if (durableObjectPath.normalize(target) !== target || !target.startsWith(`${DO_HOME}/`))
      throw new Error(
        'Durable workflow publication requires a DO SQLite path under /home/po; routed Computer and R2 paths are not supported.',
      );
    return target;
  };
  const checkDestination = (target: string) => {
    assertOwnership();
    sqlitePath(target);
    if (storage.sql.exec('SELECT path FROM po_fs_entries WHERE path = ?', target).toArray().length)
      throw Object.assign(new Error('File exists'), { code: 'EEXIST' });
    const parent = storage.sql
      .exec('SELECT kind,file_rev FROM po_fs_entries WHERE path = ?', durableObjectPath.dirname(target))
      .toArray()[0];
    if (parent?.kind !== 'directory')
      throw Object.assign(new Error('Parent directory is unavailable'), { code: 'ENOENT' });
    return parent.file_rev;
  };
  const exclusive = async (target: string, input: Uint8Array | string) => {
    const { sql } = storage;
    const spill = storage.transactionSync(() => {
      const parentRev = checkDestination(target);
      let bytes: Uint8Array;
      let sourceRev = 0;
      if (typeof input === 'string') {
        const [row] = sql
          .exec(
            "SELECT content,storage_mode,blob_id,sha256,size,file_rev FROM po_fs_entries WHERE path=? AND kind='file'",
            sqlitePath(input),
          )
          .toArray();
        if (!row) throw Object.assign(new Error('Source is unavailable'), { code: 'ENOENT' });
        if (row.storage_mode === 'r2') {
          if (
            !blobs ||
            !Number.isSafeInteger(row.size) ||
            Number(row.size) < 0 ||
            Number(row.size) > PO_FILE_LIMITS.r2MaxBytes
          )
            throw new Error('Invalid workflow blob');
          if (
            typeof row.blob_id !== 'string' ||
            typeof row.sha256 !== 'string' ||
            !sql
              .exec(
                'UPDATE po_fs_session_blob_counts SET ref_count=ref_count+1 WHERE blob_id=? AND ref_count>0 RETURNING 1',
                row.blob_id,
              )
              .toArray().length
          )
            throw new Error('Missing workflow blob reference');
          writeFileEntry(storage, target, 'file', null, {
            blobId: row.blob_id,
            sha256: row.sha256,
            size: Number(row.size),
          });
          return;
        }
        sourceRev = Number(row.file_rev);
        bytes = new Uint8Array(row.content as ArrayBuffer);
      } else bytes = input;
      if (bytes.byteLength > (blobs ? PO_FILE_LIMITS.r2MaxBytes : DO_MAX_FILE_BYTES))
        throw new Error('Workflow file exceeds the DO SQLite file size limit.');
      if (blobs) {
        const [meta] = sql.exec('SELECT inline_bytes_total FROM po_fs_meta WHERE id=1').toArray();
        if (needsSpill(bytes.byteLength, Number(meta.inline_bytes_total))) return { bytes, parentRev, sourceRev };
      }
      writeFileEntry(storage, target, 'file', bytes);
      return undefined;
    });
    if (spill && blobs) {
      const size = spill.bytes.byteLength;
      await blobs.publish(spill.bytes, (ref, sha256) => {
        if (checkDestination(target) !== spill.parentRev) throw new Error('Parent changed during blob upload');
        if (
          typeof input === 'string' &&
          !sql.exec('SELECT 1 FROM po_fs_entries WHERE path=? AND file_rev=?', input, spill.sourceRev).toArray().length
        )
          throw new Error('Source changed during blob upload');
        writeFileEntry(storage, target, 'file', null, { blobId: ref.blobId, sha256, size });
      });
    }
    files.changed(target);
  };
  const durable: WorkflowDurableHost = {
    owner,
    assertOwnership,
    isOwnerAlive,
    interruptionReason(runKey) {
      return storage.sql
        .exec('SELECT 1 FROM po_workflow_attempts WHERE run_key = ? AND result IS NULL LIMIT 1', runKey)
        .toArray().length
        ? INTERRUPTED_STEP
        : undefined;
    },
    async executeStep(request, start) {
      const runKey = request.env.WORKFLOW_RUN_KEY;
      if (!runKey) throw new Error('Durable workflow execution requires a run key.');
      const stepKey = JSON.stringify([
        request.env.WORKFLOW_JOB_NAME ?? request.env.WORKFLOW_PHASE,
        request.env.WORKFLOW_MATRIX_INDEX,
        request.stepName,
        request.attempt ?? 1,
      ]);
      const previous = storage.transactionSync(() => {
        assertOwnership();
        const row = storage.sql
          .exec('SELECT result, ref FROM po_workflow_attempts WHERE run_key = ? AND step_key = ?', runKey, stepKey)
          .toArray()[0];
        if (!row)
          storage.sql.exec(
            'INSERT INTO po_workflow_attempts (run_key, step_key, result, ref) VALUES (?, ?, NULL, NULL)',
            runKey,
            stepKey,
          );
        return row;
      });
      if (previous) {
        // ponytail: a settled turn before its gate is still interrupted. Recovering that turn needs
        // a recovered-session input to runSession and rebuilt lead/background-work state.
        if (previous.result === null)
          return {
            ref: typeof previous.ref === 'string' ? (JSON.parse(previous.ref) as StepExecution['ref']) : undefined,
            completion: Promise.resolve({ error: new Error(INTERRUPTED_STEP) }),
            stop: async () => {},
          };
        const result = JSON.parse(previous.result as string) as {
          exitCode?: number;
          error?: string;
          outputTail?: string;
          ref?: StepExecution['ref'];
          completionGuarded?: boolean;
        };
        return {
          ref: result.ref,
          completionGuarded: result.completionGuarded,
          completion: Promise.resolve(
            result.error === undefined
              ? { exitCode: result.exitCode ?? 0, outputTail: result.outputTail }
              : { error: new Error(result.error), outputTail: result.outputTail },
          ),
          stop: async () => {},
        };
      }
      const execution = await start((ref) => {
        storage.transactionSync(() => {
          assertOwnership();
          storage.sql.exec(
            'UPDATE po_workflow_attempts SET ref = ? WHERE run_key = ? AND step_key = ?',
            JSON.stringify(ref) ?? null,
            runKey,
            stepKey,
          );
        });
      });
      return {
        ...execution,
        completion: execution.completion.then((outcome) => {
          storage.transactionSync(() => {
            assertOwnership();
            // A step that parked on the person's approval has not ended: its resume runs it under the same key.
            if ('waiting' in outcome) {
              storage.sql.exec('DELETE FROM po_workflow_attempts WHERE run_key = ? AND step_key = ?', runKey, stepKey);
              return;
            }
            storage.sql.exec(
              'UPDATE po_workflow_attempts SET result = ? WHERE run_key = ? AND step_key = ?',
              JSON.stringify({
                ...outcome,
                ref: execution.ref,
                completionGuarded: execution.completionGuarded,
                ...('error' in outcome ? { error: outcome.error.message } : {}),
              }),
              runKey,
              stepKey,
            );
          });
          return outcome;
        }),
      };
    },
    async openArtifact(target) {
      assertOwnership();
      const opened = await new DoFileSystem(files, DO_HOME).openBinaryReader(target, undefined, BACKGROUND_CONTEXT);
      if (!opened.ok) {
        if (opened.error.code === 'not_found' || opened.error.code === 'is_directory') return undefined;
        throw opened.error;
      }
      const reader = opened.value;
      const info = await reader.info(BACKGROUND_CONTEXT);
      if (!info.ok) {
        await reader.close(BACKGROUND_CONTEXT);
        throw info.error;
      }
      const { size, mtimeMs } = info.value;
      if (!('versionToken' in info.value) || typeof info.value.versionToken !== 'string') {
        await reader.close(BACKGROUND_CONTEXT);
        throw new Error('Missing artifact version');
      }
      const versionToken = info.value.versionToken;
      const limit = 1024 * 1024;
      let closed = false;
      const readRange = async (start: number, end: number) => {
        if (closed || start < 0 || end < start || end >= size || end - start >= limit) return undefined;
        const result = await reader.read(start, end - start + 1, BACKGROUND_CONTEXT);
        if (result.ok) return result.value;
        if (result.error.nativeCode === 'ESTALE') return undefined;
        throw result.error;
      };
      return {
        size,
        modifiedAt: new Date(mtimeMs).toISOString(),
        version: '"' + versionToken + '"',
        readRange,
        stream(start, end) {
          let offset = start;
          return new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                const next = Math.min(end + 1, offset + limit);
                const bytes = await readRange(offset, next - 1);
                if (!bytes || bytes.length !== next - offset) throw new Error('Artifact is no longer available.');
                controller.enqueue(bytes);
                offset = next;
                if (offset > end) controller.close();
              },
            },
            { highWaterMark: 0 },
          );
        },
        async close() {
          closed = true;
          await reader.close(BACKGROUND_CONTEXT);
        },
      };
    },
    async writeExclusive(target, content) {
      return exclusive(target, typeof content === 'string' ? new TextEncoder().encode(content) : content);
    },
    async publishExclusive(source, destination) {
      return exclusive(destination, source);
    },
    async acquireRecoveryLock(target) {
      const acquisition = crypto.randomUUID();
      storage.transactionSync(() => {
        assertOwnership();
        const lock = storage.sql
          .exec('SELECT token, generation FROM po_workflow_locks WHERE path = ?', target)
          .toArray()[0];
        if (lock && isOwnerAlive({ token: String(lock.token), generation: Number(lock.generation) }))
          throw Object.assign(new Error('Workflow recovery is locked.'), { code: 'ELOCKED' });
        storage.sql.exec(
          'INSERT OR REPLACE INTO po_workflow_locks VALUES (?, ?, ?, ?)',
          target,
          owner.token,
          owner.generation,
          acquisition,
        );
      });
      return async () => {
        storage.transactionSync(() => {
          assertOwnership();
          storage.sql.exec(
            'DELETE FROM po_workflow_locks WHERE path = ? AND token = ? AND generation = ? AND acquisition = ?',
            target,
            owner.token,
            owner.generation,
            acquisition,
          );
        });
      };
    },
  };
  const unsupported = (operation: string) => (): never => {
    throw new Error(`This cloud host does not support the native workflow operation ${operation}.`);
  };
  return {
    durable,
    implicitStepPreset: EDGE_DEFAULT_PRESET,
    processId: 1,
    executablePath: '',
    platform: 'edge',
    isElectron: false,
    shellPath: '',
    // Run files live in this object's file store, whose watch reports every committed write.
    observesAllRunWrites: true,
    maxFileBytes: (target) => files.maxFileBytes(target),
    writeStdout: unsupported('writeStdout'),
    writeStderr: unsupported('writeStderr'),
    onSignal: unsupported('onSignal'),
    createTerminal: unsupported('createTerminal'),
    serveTerminal: unsupported('serveTerminal'),
    connectTerminal: unsupported('connectTerminal'),
    createPrompt: unsupported('createPrompt'),
    importJobTools: async () => {
      throw new Error('Workflow jobTools are not available on this cloud host.');
    },
    openArtifact: (target) => durable.openArtifact(target),
    writeExclusive: (target, content) => durable.writeExclusive(target, content),
    publishExclusive: (source, destination) => durable.publishExclusive(source, destination),
    acquireRecoveryLock: (target, options) => durable.acquireRecoveryLock(target, options),
    setMode: async (target) => {
      // SQLite files have no executable mode. Shell scripts are passed explicitly to the shell.
      assertOwnership();
      sqlitePath(target);
    },
    spawn: unsupported('spawn'),
    signal: unsupported('signal'),
    inspectProcesses: unsupported('inspectProcesses'),
    readTerminalState: unsupported('readTerminalState'),
    restoreTerminalState: unsupported('restoreTerminalState'),
  };
}
