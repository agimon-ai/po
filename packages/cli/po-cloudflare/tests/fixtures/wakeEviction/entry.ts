import type { PoWakeAlarm, WakeAdmission } from '@agimon-ai/po-wake';
import type { AlarmInvocationInfo, DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import { Effect } from 'effect';

import type { WakeDeadline } from '../../../../../foundations/po-wake/src/services/wakeDeadlines/type';
import { createWakeRootValue } from '../../../../../foundations/po-wake/src/services/wakeRoot';
import { SessionDeadlines } from '../../../src/composition/sessionDeadlines';
import { createWakeAdmission, type WakeAdmissionMessage } from '../../../src/composition/wakeAdmission';

interface Env {
  WAKE: DurableObjectNamespace;
}

interface StarterRecord {
  issuer: string;
  subject: string;
}

interface WorkflowWake {
  sessionId: string;
  workspaceId: string;
}

interface DeadlineRow {
  workspace_id: string;
  session_id: string;
  slot: WakeDeadline['slot'];
  due_at: number;
  request_id: string;
  retry_count: number;
  created_at: number;
}

interface AdmissionRow {
  request_id: string;
  actor_subject: string;
  custom_type: string;
  content: string;
  display: number;
  details: string | null;
  admitted_at: number;
}

interface RecordedEvent {
  type: string;
  instance: string;
  at: number;
  detail?: string;
}

const ASSISTANT_WAKE_ALARM = 'bot-wake' as const;
const WORKFLOW_WAKE_KEY = 'po-workflow-wake';
const STARTER_KEY = 'wake-starter';
const DELIVERY_DELAY_KEY = 'delivery-delay-ms';
const AWAIT_DELIVERIES_KEY = 'await-deliveries';
const REFUSED_KEY = 'wake-refused';

type AdmissionScenario =
  | 'fresh'
  | 'unauthorized'
  | 'takeover'
  | 'stale-before-submit'
  | 'stale-during-verify'
  | 'non-stale-verify-error'
  | 'runtime-unavailable';

export class WakeEvictionObject {
  private readonly instance = crypto.randomUUID();
  private fetches = 0;
  private readonly deadlines: SessionDeadlines;
  private readonly sql;

  constructor(private readonly state: DurableObjectState) {
    this.deadlines = new SessionDeadlines(
      state.storage as unknown as ConstructorParameters<typeof SessionDeadlines>[0],
    );
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS wake_deadlines (
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, session_id, slot)
      );
      CREATE TABLE IF NOT EXISTS wake_admissions (
        request_id TEXT PRIMARY KEY,
        actor_subject TEXT NOT NULL,
        custom_type TEXT NOT NULL,
        content TEXT NOT NULL,
        display INTEGER NOT NULL,
        details TEXT,
        admitted_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wake_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        instance TEXT NOT NULL,
        at INTEGER NOT NULL,
        detail TEXT
      );
    `);
  }

  private recordEvent(type: string, detail?: string): void {
    this.sql.exec(
      'INSERT INTO wake_events (type, instance, at, detail) VALUES (?, ?, ?, ?)',
      type,
      this.instance,
      Date.now(),
      detail ?? null,
    );
  }

  private listAdmissions(): AdmissionRow[] {
    return this.sql
      .exec(
        'SELECT request_id, actor_subject, custom_type, content, display, details, admitted_at FROM wake_admissions ORDER BY admitted_at',
      )
      .toArray() as unknown as AdmissionRow[];
  }

  private listEvents(): RecordedEvent[] {
    return this.sql
      .exec('SELECT type, instance, at, detail FROM wake_events ORDER BY id')
      .toArray() as unknown as RecordedEvent[];
  }

  private createDeadlineStore() {
    const readRow = (row: DeadlineRow): WakeDeadline =>
      ({
        workspaceId: String(row.workspace_id),
        sessionId: String(row.session_id),
        slot: String(row.slot) as WakeDeadline['slot'],
        at: Number(row.due_at),
        requestId: String(row.request_id),
        attempts: Number(row.retry_count),
        version: 1,
      }) as WakeDeadline;
    const due = async (now: number): Promise<WakeDeadline[]> => {
      const rows = this.sql
        .exec(
          'SELECT workspace_id, session_id, slot, due_at, request_id, retry_count, created_at FROM wake_deadlines WHERE due_at <= ? ORDER BY due_at ASC',
          now,
        )
        .toArray() as unknown as DeadlineRow[];
      return rows.map(readRow);
    };
    const next = async (): Promise<number | undefined> => {
      const rows = this.sql.exec('SELECT MIN(due_at) AS next_due FROM wake_deadlines').toArray() as Array<{
        next_due: number | null;
      }>;
      const value = rows[0]?.next_due;
      return value === null || value === undefined ? undefined : Number(value);
    };
    const current = async (row: WakeDeadline): Promise<boolean> => {
      const rows = this.sql
        .exec(
          'SELECT request_id FROM wake_deadlines WHERE workspace_id = ? AND session_id = ? AND slot = ? AND request_id = ?',
          row.workspaceId,
          row.sessionId,
          row.slot,
          row.requestId,
        )
        .toArray();
      return rows.length > 0;
    };
    const complete = async (row: WakeDeadline, nextAt?: number, retry?: boolean): Promise<void> => {
      if (nextAt !== undefined) {
        this.sql.exec(
          'UPDATE wake_deadlines SET due_at = ?, retry_count = retry_count + ? WHERE workspace_id = ? AND session_id = ? AND slot = ? AND request_id = ?',
          nextAt,
          retry ? 1 : 0,
          row.workspaceId,
          row.sessionId,
          row.slot,
          row.requestId,
        );
        return;
      }
      this.sql.exec(
        'DELETE FROM wake_deadlines WHERE workspace_id = ? AND session_id = ? AND slot = ? AND request_id = ?',
        row.workspaceId,
        row.sessionId,
        row.slot,
        row.requestId,
      );
    };
    return {
      due,
      next,
      current,
      complete,
      ensureStartupReminder: async (owner: WorkflowWake, at: number) => {
        this.sql.exec(
          `INSERT INTO wake_deadlines (workspace_id, session_id, slot, due_at, request_id, retry_count, created_at)
           SELECT ?, ?, 'reminder', ?, ?, 0, ? WHERE NOT EXISTS (
             SELECT 1 FROM wake_deadlines WHERE workspace_id = ? AND session_id = ?
           )`,
          owner.workspaceId,
          owner.sessionId,
          at,
          crypto.randomUUID(),
          at,
          owner.workspaceId,
          owner.sessionId,
        );
      },
      schedule: async () => undefined,
      cancel: async () => undefined,
      planned: async () => undefined,
      plan: async () => false,
      dropModelPlan: async () => undefined,
      list: async () => [] as WakeDeadline[],
      planner: async () => ({}),
      setPlanner: async () => undefined,
      evaluator: async () => ({}),
      setEvaluator: async () => undefined,
    };
  }

  /**
   * Uses the production createWakeAdmission factory over real DO storage so all
   * admission, starter-takeover, refusal, and verifyFresh branches are tested
   * against the real implementation inside workerd.
   */
  private buildAdmission(params: {
    recordedStarter: StarterRecord | undefined;
    refusedState: { refused: boolean };
    assertAuthorized: () => Promise<void>;
    submitWorkflowPrompt: (
      message: WakeAdmissionMessage,
      actor: { kind: 'member'; issuer: string; subject: string },
      requestId: string,
      verify: () => Promise<void>,
    ) => Promise<{ settled: Promise<void> } | false>;
    runtimeAvailable?: boolean;
    runtimeChangesBeforeVerify?: boolean;
  }): WakeAdmission {
    let wakeRefusalNotice: (() => Promise<void>) | undefined;
    let runtimeReads = 0;
    const runtime =
      params.runtimeAvailable === false ? undefined : { submitWorkflowPrompt: params.submitWorkflowPrompt };
    return createWakeAdmission({
      readExecutionState: async () => ({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
      recordedStarter: params.recordedStarter,
      currentStarter: () => this.state.storage.get<StarterRecord>(STARTER_KEY),
      getRuntime: () => {
        runtimeReads++;
        if (params.runtimeChangesBeforeVerify && runtimeReads > 1) return undefined;
        return runtime;
      },
      assertAuthorized: params.assertAuthorized,
      isRefused: () => params.refusedState.refused,
      onRefused: async () => {
        params.refusedState.refused = true;
        await this.deadlines.set(ASSISTANT_WAKE_ALARM, undefined);
        await wakeRefusalNotice?.();
      },
      setRefusalNotice: (notify) => {
        wakeRefusalNotice = notify;
        return () => {
          if (wakeRefusalNotice === notify) wakeRefusalNotice = undefined;
        };
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    this.fetches++;
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/arm') {
      const body = (await request.json()) as {
        sessionId: string;
        workspaceId?: string;
        slot?: WakeDeadline['slot'];
        dueAt: number;
        requestId: string;
        starter: StarterRecord;
        delayMs?: number;
        awaitDeliveries?: boolean;
        alreadyAdmitted?: boolean;
      };
      const workspaceId = body.workspaceId ?? 'ws-1';
      const slot = body.slot ?? 'reminder';
      await this.state.storage.put(WORKFLOW_WAKE_KEY, {
        sessionId: body.sessionId,
        workspaceId,
      } satisfies WorkflowWake);
      await this.state.storage.put(STARTER_KEY, body.starter);
      await this.state.storage.put('recorded-starter', body.starter);
      await this.state.storage.put(DELIVERY_DELAY_KEY, body.delayMs ?? 0);
      await this.state.storage.put(AWAIT_DELIVERIES_KEY, body.awaitDeliveries ?? true);
      await this.state.storage.put(REFUSED_KEY, false);
      this.sql.exec(
        'INSERT OR REPLACE INTO wake_deadlines (workspace_id, session_id, slot, due_at, request_id, retry_count, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
        workspaceId,
        body.sessionId,
        slot,
        body.dueAt,
        body.requestId,
        Date.now(),
      );
      if (body.alreadyAdmitted) {
        this.sql.exec(
          'INSERT OR IGNORE INTO wake_admissions (request_id, actor_subject, custom_type, content, display, details, admitted_at) VALUES (?, ?, ?, ?, 1, NULL, ?)',
          body.requestId,
          body.starter.subject,
          'po-wake-nudge',
          'already-admitted-before-eviction',
          Date.now(),
        );
      }
      await this.deadlines.set(ASSISTANT_WAKE_ALARM, body.dueAt);
      const gen = await this.deadlines.generation(ASSISTANT_WAKE_ALARM);
      this.recordEvent('armed', `${body.requestId}:gen=${gen ?? 'none'}`);
      return Response.json({
        instance: this.instance,
        alarm: await this.deadlines.get(ASSISTANT_WAKE_ALARM),
        generation: gen,
      });
    }

    if (request.method === 'POST' && url.pathname === '/set-starter') {
      const body = (await request.json()) as { starter: StarterRecord };
      await this.state.storage.put(STARTER_KEY, body.starter);
      this.recordEvent('starter-changed', body.starter.subject);
      return Response.json({ ok: true, starter: body.starter });
    }

    if (request.method === 'POST' && url.pathname === '/test-replace-gen') {
      const body = (await request.json()) as {
        firstAt: number;
        secondAt: number;
        retryAt: number;
      };
      await this.deadlines.set(ASSISTANT_WAKE_ALARM, body.firstAt);
      const oldGen = await this.deadlines.generation(ASSISTANT_WAKE_ALARM);
      await this.deadlines.set(ASSISTANT_WAKE_ALARM, body.secondAt);
      const newGen = await this.deadlines.generation(ASSISTANT_WAKE_ALARM);
      const replaced = await this.deadlines.replaceIfGen(ASSISTANT_WAKE_ALARM, oldGen, body.retryAt);
      const alarmAfter = await this.deadlines.get(ASSISTANT_WAKE_ALARM);
      return Response.json({ oldGen, newGen, replaced, alarmAfter });
    }

    if (request.method === 'POST' && url.pathname === '/run-admission') {
      const body = (await request.json()) as { scenario: AdmissionScenario };
      return Response.json(await this.runAdmissionScenario(body.scenario));
    }

    if (request.method === 'GET' && url.pathname === '/state') {
      return Response.json({
        instance: this.instance,
        fetches: this.fetches,
        alarm: await this.deadlines.get(ASSISTANT_WAKE_ALARM),
        admissions: this.listAdmissions(),
        events: this.listEvents(),
        pendingDeadlines: this.sql
          .exec('SELECT workspace_id, session_id, slot, due_at, request_id, retry_count FROM wake_deadlines')
          .toArray(),
      });
    }

    return new Response('Not found', { status: 404 });
  }

  private async runAdmissionScenario(scenario: AdmissionScenario) {
    const starter: StarterRecord = { issuer: 'https://issuer.test', subject: 'user-a' };
    await this.state.storage.put(STARTER_KEY, starter);
    await this.deadlines.set(ASSISTANT_WAKE_ALARM, Date.now() + 60_000);
    const refusedState = { refused: false };
    let submitCalls = 0;
    let refusalNotices = 0;
    let verifyFreshCalls = 0;
    let capturedMessage: unknown;
    let capturedActor: unknown;
    let capturedRequestId: string | undefined;

    if (scenario === 'takeover') {
      await this.state.storage.put(STARTER_KEY, { issuer: 'https://issuer.test', subject: 'user-b' });
    }

    const admission = this.buildAdmission({
      recordedStarter: starter,
      refusedState,
      runtimeAvailable: scenario !== 'runtime-unavailable',
      assertAuthorized: async () => {
        if (scenario === 'unauthorized') throw new Error('wake revoked');
      },
      submitWorkflowPrompt: async (message, actor, requestId, verify) => {
        submitCalls++;
        capturedMessage = message;
        capturedActor = actor;
        capturedRequestId = requestId;
        if (scenario === 'non-stale-verify-error') {
          throw new Error('runtime submit transport failed');
        }
        await verify();
        return { settled: Promise.resolve() };
      },
    });
    admission.onRefused?.(async () => {
      refusalNotices++;
    });

    const verifyFresh = async () => {
      verifyFreshCalls++;
      if (scenario === 'stale-before-submit') return false;
      if (scenario === 'stale-during-verify') return verifyFreshCalls === 1;
      return true;
    };

    try {
      const admitted = await admission.submit(
        {
          type: 'po-wake-nudge',
          text: 'Check the upcoming calendar event.',
          display: true,
          details: { initiative: { kind: 'wake', slot: 'reminder' } },
        },
        `req-${scenario}`,
        verifyFresh,
      );
      return {
        admitted: Boolean(admitted),
        submitCalls,
        refusalNotices,
        verifyFreshCalls,
        alarmAfter: await this.deadlines.get(ASSISTANT_WAKE_ALARM),
        capturedMessage,
        capturedActor,
        capturedRequestId,
      };
    } catch (error) {
      return {
        threw: error instanceof Error ? error.message : String(error),
        submitCalls,
        refusalNotices,
        verifyFreshCalls,
        alarmAfter: await this.deadlines.get(ASSISTANT_WAKE_ALARM),
      };
    }
  }

  async alarm(_info: AlarmInvocationInfo): Promise<void> {
    try {
      const assistantGen = await this.deadlines.dueGeneration(ASSISTANT_WAKE_ALARM);
      if (assistantGen === undefined) return;
      const wake = await this.state.storage.get<WorkflowWake>(WORKFLOW_WAKE_KEY);
      if (!wake) {
        await this.deadlines.clearIfGen(ASSISTANT_WAKE_ALARM, assistantGen);
        return;
      }
      const recordedStarter = await this.state.storage.get<StarterRecord>('recorded-starter');
      const delayMs = (await this.state.storage.get<number>(DELIVERY_DELAY_KEY)) ?? 0;
      const awaitDeliveries = (await this.state.storage.get<boolean>(AWAIT_DELIVERIES_KEY)) ?? true;
      const retryAt = Date.now() + 60_000;
      if (!(await this.deadlines.replaceIfGen(ASSISTANT_WAKE_ALARM, assistantGen, retryAt))) {
        this.recordEvent('gen-mismatch-skip', `gen=${assistantGen}`);
        return;
      }

      this.recordEvent('alarm-fired', `fetches=${this.fetches},awaitDeliveries=${awaitDeliveries}`);

      let alarmHandler: (() => Promise<void>) | undefined;
      const alarm: PoWakeAlarm = {
        awaitDeliveries,
        arm: (at) => this.deadlines.set(ASSISTANT_WAKE_ALARM, at),
        onAlarm: (handler) => {
          alarmHandler = handler;
          return () => {
            if (alarmHandler === handler) alarmHandler = undefined;
          };
        },
      };

      const store = this.createDeadlineStore();
      const root = createWakeRootValue(
        () => [
          {
            sessionId: wake.sessionId,
            workspaceId: wake.workspaceId,
            cwd: '/workspace',
            bot: {} as never,
          },
        ],
        (error) => {
          this.recordEvent('root-error', error instanceof Error ? error.message : String(error));
        },
        {
          invocation: {
            runExit: (program: Effect.Effect<void, unknown>) => Effect.runPromiseExit(program),
          } as never,
          store: store as never,
          alarm,
          sessions: {
            dormant: () => [],
            directoryReady: () => true,
            readExecutionState: async () => ({
              isIdle: true,
              hasPendingMessages: false,
              awaitingInput: false,
              pendingApprovalCount: 0,
            }),
          } as never,
        },
        Date.now,
        { awaitDeliveries },
      );

      const refusedState = { refused: false };
      const admission = this.buildAdmission({
        recordedStarter,
        refusedState,
        assertAuthorized: async () => {
          if (await this.state.storage.get<boolean>(REFUSED_KEY)) {
            throw new Error('wake refused');
          }
        },
        submitWorkflowPrompt: async (message, actor, requestId, verify) => {
          await verify();
          const cursor = this.sql.exec(
            'INSERT OR IGNORE INTO wake_admissions (request_id, actor_subject, custom_type, content, display, details, admitted_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            requestId,
            actor.subject,
            message.customType,
            message.content,
            message.display ? 1 : 0,
            message.details === undefined ? null : JSON.stringify(message.details),
            Date.now(),
          );
          return cursor.rowsWritten > 0 ? { settled: Promise.resolve() } : false;
        },
      });

      let deliverySettled = false;
      const detach = root.attach(
        wake.sessionId,
        async () => undefined,
        async (row, current) => {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (!(await current())) {
            deliverySettled = true;
            return {};
          }
          const existing = this.sql
            .exec('SELECT request_id FROM wake_admissions WHERE request_id = ?', row.requestId)
            .toArray();
          if (existing.length > 0) {
            this.recordEvent('deduped-existing', row.requestId);
            deliverySettled = true;
            return {};
          }
          const admitted = await admission.submit(
            {
              type: 'po-wake-nudge',
              text: `wake:${row.slot}`,
              display: true,
              details: { initiative: { kind: 'wake', slot: row.slot } },
            },
            row.requestId,
            current,
          );
          if (admitted) {
            this.recordEvent('admitted', `${row.requestId}:${recordedStarter?.subject ?? 'none'}`);
          } else {
            this.recordEvent('suppressed', `${row.requestId}:${recordedStarter?.subject ?? 'none'}`);
          }
          deliverySettled = true;
          return {};
        },
      );

      const stop = await root.start();
      try {
        await alarmHandler?.();
        this.recordEvent('alarm-returned', `deliverySettled=${deliverySettled}`);
      } finally {
        detach();
        stop();
      }
    } catch (error) {
      this.recordEvent('alarm-error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get('id') ?? 'default';
    const stub = env.WAKE.get(env.WAKE.idFromName(id));
    const response = await stub.fetch(request.url, {
      method: request.method,
      body: request.method === 'POST' ? await request.text() : undefined,
    });
    return new Response(await response.text(), {
      status: response.status,
      headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
    });
  },
};

export { worker as default };
