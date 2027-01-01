import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { PO_FEEDBACK_WAIT_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { PO_DB_FILE } from '@agimon-ai/po-db';
import { expect, it, vi } from 'vitest';

import * as servers from '../../src/builders/server/headlessServer';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';

/** Task has the due work. Calendar moves the expiry of its evidence on every read, which must not cost a second answer. */
const EVIDENCE_LAYERS = ['agent/po-task', 'automation/po-calendar'].map((layer) =>
  resolve(import.meta.dirname, '../../../../../layers', layer),
);
const textOf = (content: string | { text?: string }[]): string =>
  typeof content === 'string' ? content : content.map(({ text }) => text ?? '').join('\n');

type Host = Parameters<typeof servers.serveHeadlessServer>[0] & { url: string };

/** A real server with a scripted model. 'answer' sees the last message of each request. */
async function fixture(answer: (lastMessage: string) => string, packages: readonly string[] = []) {
  const notices: string[] = [];
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    prompts.push(body);
    const content = answer(textOf(JSON.parse(body).messages.at(-1).content));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: ' +
        JSON.stringify({
          id: 'probe',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const root = mkdtempSync(join(tmpdir(), 'po-coordinator-wake-'));
  const cwd = join(root, 'workspace');
  const pi = join(root, '.po', 'agent');
  const tokenFile = join(root, 'token');
  mkdirSync(join(cwd, '.po'), { recursive: true });
  mkdirSync(pi, { recursive: true });
  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', pi);
  writeFileSync(tokenFile, 'test-token', { mode: 0o600 });
  writeFileSync(
    join(root, '.po/presets.yaml'),
    JSON.stringify({
      default: { packages: [] },
      defaultPreset: 'bare',
      preset: { bare: { description: 'Fixture', layers: packages.length ? ['extra'] : [] } },
      ...(packages.length ? { layers: { extra: { packages } } } : {}),
    }),
  );
  writeFileSync(join(root, '.po/domains.yaml'), 'domains: {default: {plugins: []}}');
  writeFileSync(
    join(pi, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
          api: 'openai-completions',
          apiKey: 'test',
          models: [{ id: 'probe', name: 'Probe' }],
        },
      },
    }),
  );
  writeFileSync(join(root, '.po/config.yaml'), 'models: {default: fixture/probe}');
  async function withHost<T>(check: (host: Host) => Promise<T>) {
    const stop = new AbortController();
    const listen = servers.serveHeadlessServer;
    const ready = Promise.withResolvers<Host>();
    const spy = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
      const server = await listen(options);
      ready.resolve({ ...options, url: server.url });
      return server;
    });
    const running = runServerRuntime(
      { noSession: true, tokenFile, launchArgs: ['--preset', 'bare'], sessionName: 'fixture', webPort: 0 },
      {
        cwd,
        environment: {
          HOME: root,
          PI_CODING_AGENT_DIR: pi,
          PO_AUTO_SYNC: '0',
          PATH: process.env.PATH,
          PO_CHECKOUT_PACKAGES: JSON.stringify(
            Object.fromEntries(packages.map((layer) => ['@agimon-ai/' + basename(layer), layer])),
          ),
        },
        signal: stop.signal,
        notice: (message) => {
          notices.push(message);
        },
        resolveHarnessOptions,
      },
    );
    try {
      const host = await Promise.race([
        ready.promise,
        running.then((): never => {
          throw new Error('Server stopped before listening');
        }),
      ]);
      // The bare preset has no Feedback layer. Explicitly attest its empty queue on each restart.
      const scope = await host.headlessHub.sessionParentScope(undefined);
      await scope.bind(PO_FEEDBACK_WAIT_CONTRACT, { read: () => ({ revision: 'fixture', pendingIds: [] }) });
      return await check(host);
    } finally {
      stop.abort();
      spy.mockRestore();
      await running;
    }
  }
  const deadlines = (workspaceId: string, sessionId: string) => {
    const db = new DatabaseSync(join(root, '.po', ...PO_DB_FILE), { readOnly: true });
    try {
      return db
        .prepare(
          'SELECT slot, at, request_id FROM agimon_ai_po_wake_11ff0cda_deadlines WHERE workspace_id = ? AND session_id = ? ORDER BY slot',
        )
        .all(workspaceId, sessionId);
    } finally {
      db.close();
    }
  };
  async function promote(host: Host, workspaceId: string, sessionId: string) {
    const response = await fetch(host.url + '/api/workspaces/' + workspaceId + '/sessions/' + sessionId + '/role', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        coordinator: true,
        assistant: true,
        expectedCoordinatorSessionIds: [],
      }),
    });
    expect(response.status, await response.text()).toBe(200);
  }
  const evaluations = (sessionId: string) => {
    const journal = new DatabaseSync(join(pi, 'server/sessions/durable-v1', sessionId + '.sqlite'), { readOnly: true });
    try {
      return journal
        .prepare(
          "SELECT record->>'$.data.slot' AS slot, record->>'$.data.status' AS status, record->>'$.data.turnsUsed' AS turns FROM entries WHERE record->>'kind'='po.wake-outcome' AND record->>'$.data.kind'='evaluator' ORDER BY slot",
        )
        .all();
    } finally {
      journal.close();
    }
  };
  const setDeadlines = (sql: string, ...values: (string | number)[]) => {
    const db = new DatabaseSync(join(root, '.po', ...PO_DB_FILE));
    try {
      db.prepare(sql).run(...values);
    } finally {
      db.close();
    }
  };
  const dispose = () => {
    server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  };
  return { notices, prompts, root, cwd, pi, withHost, deadlines, setDeadlines, promote, evaluations, dispose };
}

it('evaluates an overdue check-in on one dormant restart and releases after advancing its deadline', async () => {
  const quiet = JSON.stringify({ shouldAct: false, action: null, nextWakeMs: 3600000 });
  const { notices, prompts, cwd, withHost, deadlines, setDeadlines, promote, evaluations, dispose } = await fixture(
    () => quiet,
  );
  try {
    const { workspaceId, sessionId } = await withHost(async (host) => {
      const { sessionId } = await host.headlessHub.sessionService.create({
        cwd,
        name: 'Fixture',
        selection: { preset: 'bare' },
      });
      const workspaceId = host.headlessHub.session(sessionId)!.workspaceId!;
      expect(deadlines(workspaceId, sessionId)).toEqual([]);
      const receipt = await host.headlessHub.sessionService.prompt!(sessionId, 'Remember fixture history marker.');
      await receipt.settled;
      await promote(host, workspaceId, sessionId);
      // Without standing work only the check-in is planned.
      await expect.poll(() => deadlines(workspaceId, sessionId).map((row) => row.slot)).toEqual(['reminder']);
      return { workspaceId, sessionId };
    });
    // Use the default steering packet and inherited model.
    setDeadlines(
      'UPDATE agimon_ai_po_wake_11ff0cda_deadlines SET at = ? WHERE session_id = ?',
      Date.now() - 1,
      sessionId,
    );
    const overdue = deadlines(workspaceId, sessionId);
    expect(overdue.map((row) => row.slot)).toEqual(['reminder']);
    notices.length = 0;
    prompts.length = 0;
    await withHost(async (host) => {
      const boots = () => notices.filter((line) => line.includes(sessionId) && line.includes('(boot):'));
      await expect.poll(() => boots().some((line) => line.endsWith('dormant.')), { timeout: 20000 }).toBe(true);
      // Give an immediately rearmed alarm a chance to fire again.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(boots().filter((line) => line.endsWith('opening.'))).toHaveLength(1);
      expect(notices.filter((line) => line.startsWith('Wake:'))).toEqual([]);
      expect(host.headlessHub.session(sessionId)).toBeUndefined();
      expect(evaluations(sessionId)).toMatchObject([{ slot: 'reminder', status: 'no-op' }]);
      expect(evaluations(sessionId).every(({ turns }) => Number(turns) > 0)).toBe(true);
      for (const prompt of prompts) expect(prompt).toContain('Remember fixture history marker.');
      expect(prompts.some((prompt) => prompt.includes('Slot: reminder') && prompt.includes('shouldAct'))).toBe(true);
      for (const row of overdue) {
        const next = deadlines(workspaceId, sessionId).find((entry) => entry.slot === row.slot);
        expect(next?.request_id).not.toBe(row.request_id);
        expect(next?.at).toBeGreaterThan(Date.now() + 60000);
      }
    });
  } finally {
    dispose();
  }
}, 90000);

it('shows the wake check the task that is due, asks it once, and starts the assistant on its answer', async () => {
  const isCheck = (message: string) => message.includes('## Wake Check');
  const { prompts, pi, cwd, withHost, setDeadlines, promote, evaluations, dispose } = await fixture(
    (message) =>
      isCheck(message)
        ? JSON.stringify({
            checkpoint: { rationale: 'Nothing speaks against the review' },
            shouldAct: true,
            intent: 'act',
            action: 'Start the readiness review.',
            evidenceRefs: ['due:1'],
          })
        : 'Review finished.',
    EVIDENCE_LAYERS,
  );
  try {
    const { workspaceId, sessionId } = await withHost(async (host) => {
      const { sessionId } = await host.headlessHub.sessionService.create({
        cwd,
        name: 'Fixture',
        selection: { preset: 'bare' },
      });
      const workspaceId = host.headlessHub.session(sessionId)!.workspaceId!;
      await (
        await host.headlessHub.sessionService.prompt!(sessionId, 'Review readiness every day.')
      ).settled;
      await promote(host, workspaceId, sessionId);
      return { workspaceId, sessionId };
    });
    // A daily task the sleeping assistant has not done yet, with its wake overdue.
    const created = new Date(Date.now() - 26 * 3_600_000).toISOString();
    mkdirSync(join(pi, 'po-task', sessionId), { recursive: true });
    writeFileSync(
      join(pi, 'po-task', sessionId, 'tasks.json'),
      JSON.stringify({
        version: 1,
        rev: 1,
        nextId: 2,
        tasks: [
          {
            id: 1,
            subject: 'Review enterprise readiness daily',
            status: 'pending',
            createdAt: created,
            updatedAt: created,
            timebox: { window: '1d', target: 1, anchor: created, zone: 'UTC' },
          },
        ],
      }),
    );
    setDeadlines('DELETE FROM agimon_ai_po_wake_11ff0cda_deadlines WHERE session_id = ?', sessionId);
    setDeadlines(
      'INSERT INTO agimon_ai_po_wake_11ff0cda_deadlines (workspace_id, session_id, slot, at, request_id) VALUES (?, ?, ?, ?, ?)',
      workspaceId,
      sessionId,
      'routine',
      Date.now() - 1,
      'wake-due-task',
    );
    prompts.length = 0;
    const seen = () => prompts.map((body) => textOf(JSON.parse(body).messages.at(-1).content));
    await withHost(async () => {
      await expect.poll(() => seen().filter((message) => !isCheck(message)).length, { timeout: 30_000 }).toBe(1);
    });
    const checks = seen().filter(isCheck);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain('[due:1] Review enterprise readiness daily');
    // Evidence of another plugin, which must be able to register with the evidence service.
    expect(checks[0]).toContain('- po-task:opportunity:ready:1');
    expect(checks[0]).toContain('po-calendar:guidance:scheduling');
    const handedOver = seen().find((message) => !isCheck(message));
    expect(handedOver).toContain('Start the readiness review.');
    expect(handedOver).toContain('Run standing task #1');
    expect(evaluations(sessionId)).toMatchObject([{ slot: 'routine', status: 'act', turns: 1 }]);
  } finally {
    dispose();
  }
}, 90000);
