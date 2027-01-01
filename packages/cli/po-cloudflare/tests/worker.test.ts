// Phase 4 proof: the real Po Worker in workerd. The edge build (tsdown.config.ts) runs first,
// then wrangler's harness serves an isolated test build against a scripted OpenAI-compatible stub.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { identityProofFields, type IdentityProof } from '@agimon-ai/po-core';
import { PO_CLIENT_METADATA_HEADER, encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import {
  createProtocolClient,
  PoChannelsContract,
  PoHubContract,
  PoSessionContract,
  PoThreadContract,
  type ProtocolClient,
  type SessionRef,
  webSocketLink,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import { attestationBytes } from '@agimon-ai/po-web-security';
import type { DurableObjectNamespace, R2Bucket } from '@cloudflare/workers-types';
import { build } from 'tsdown';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { importLiteral } from '../edgeBuild';
import workerBuild from '../tsdown.config';
import { DB_PROBE, dbProbeStatements, probeManifest } from './fixtures/probeMigrations';
import { ownerRestartPlugin, restartOwner } from './fixtures/restartOwner';

const approval = sanitizePluginDbPrefix('@agimon-ai/po-approval');
const workflowPrefix = sanitizePluginDbPrefix('@agimon-ai/po-workflow');
const logPrefix = sanitizePluginDbPrefix('@agimon-ai/po-log');
const wake = sanitizePluginDbPrefix('@agimon-ai/po-wake');
const probePrefix = sanitizePluginDbPrefix('@po-test/edge-db-probe');
const forward = sanitizePluginDbPrefix('@po-test/edge-forward');
const ROOT = resolve(import.meta.dirname, '..');
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'po-worker-approval-'));
const TOKEN = 'test-token';
const REPLY = 'scripted hello';
const SUBAGENT_REPLY = 'subagent says pong';
const NO_PROFILE_SESSIONS = ['workflow-agent-session', 'subagent-session', 'fork-session'] as const;
const LINGER_MS = 30_000;
const STORED_WORKFLOW_NAME = 'proof.workflow.yml';
const STORED_WORKFLOW_PATH = `/home/po/.po/workflows/host/${STORED_WORKFLOW_NAME}`;
const STORED_WORKFLOW_NEIGHBOR = 'neighbor.workflow.yaml';
const SCRIPTS: Record<string, string> = {
  'edge-exec-proof': 'return [6, 7].reduce((value, next) => value * next, 1);',
  // Code mode withdraws write_plan while Plan is active, so the save goes through the plan namespace.
  'edge-plan-proof': `return await plan.writePlan(${JSON.stringify('# Edge plan\n\nKeep the save durable.')});`,
  'edge-scaffold-proof': `const input = {
  boilerplate: 'scaffold-po-extension',
  targetFolder: 'packages',
  variables: { packageName: 'po-edge', packageDescription: 'Edge proof', packageKeyword: 'edge-proof', commandName: 'po-edge', commandDescription: 'Edge proof' },
};
const before = await scaffold.preview(input);
const created = await scaffold.create(input);
let secondPreviewError = '';
try {
  await scaffold.preview(input);
} catch (error) {
  secondPreviewError = error instanceof Error ? error.message : String(error);
}
return { previewed: before.files.length, created: created.createdFiles.length, secondPreviewError };`,
  'edge-workflow-list': 'return await workflow.list();',
  'edge-calendar-proof': 'return { calendar: typeof calendar, events: (await calendar.list()).events.length };',
  'edge-workflow-launch': 'return await workflow.launch({ workflowPath: "/workspace/proof.yml" });',
  'edge-stored-workflow': `const workflowPath = ${JSON.stringify(STORED_WORKFLOW_PATH)};
const listed = await workflow.list();
const validation = await workflow.validate({ workflowPath });
return { listed, valid: validation.valid, launch: validation.valid ? await workflow.launch({ workflowPath }) : null };`,
  'edge-stored-delete': `try {
  return await workflow.deleteDefinition({ source: 'host', key: ${JSON.stringify(STORED_WORKFLOW_NAME)} });
} catch (error) { return { name: error.name, approvalId: error.approvalId }; }`,
  'edge-restart-launch': 'return await workflow.launch({ workflowPath: "/workspace/restart.yml" });',
  'edge-park-launch': 'return await workflow.launch({ workflowPath: "/workspace/park.yml" });',
  'edge-web-proof': 'return { page: typeof page, browser: typeof browser };',
  'edge-gated-proof': `await edgeProbe.mark();
try { await edgeProbe.send(['ann'], { note: 'saved-only' }); }
catch (e) { return { name: e.name, approvalId: e.approvalId, continued: true }; }
return 'unexpected execution';`,
  'edge-inspect-proof': 'return await edgeProbe.inspect();',
  'edge-hosted-settings': 'return await edgeProbe.hostedSettings();',
  'edge-files-seed': 'await edgeProbe.seedFile(); return true;',
  'edge-files-inspect': 'return { content: await edgeProbe.readFile() };',
  'edge-files-history': 'return await edgeProbe.fileHistory();',
  'edge-prompts-save': 'return await edgeProbe.promptLibrary("PUT");',
  'edge-prompts-list': 'return await edgeProbe.promptLibrary("GET");',
  'edge-prompts-delete': 'return await edgeProbe.promptLibrary("DELETE");',
  'edge-logs-proof':
    'try { await logsink.status(); return { unexpected: true }; } catch (error) { return { error: error.message }; }',
};
function fileCall(name: 'read' | 'write' | 'edit' | 'grep', input: Record<string, unknown>) {
  return { name: 'exec', input: { code: `return (await files.${name}(${JSON.stringify(input)})).content` } };
}

/** Code mode owns delegation on every host, so the direct subagent tool is hidden here. */
function teamStart(request: Record<string, unknown>) {
  return { name: 'exec', input: { code: `return await team.start(${JSON.stringify({ requests: [request] })})` } };
}

const TOOL_CALLS: Record<string, { name: string; input: Record<string, unknown> }> = {
  'edge-workflow-seed': fileCall('write', {
    path: '/workspace/proof.yml',
    content:
      'name: Cloud agent proof\nrunConfig:\n  preset: default\njobs:\n  work:\n    steps:\n      - name: Answer\n        customRun:\n          prompt: Say scripted hello\n',
  }),
  'edge-library-write': fileCall('write', {
    path: STORED_WORKFLOW_PATH,
    content:
      'name: Stored edge proof\nrunConfig:\n  preset: default\njobs:\n  work:\n    steps:\n      - name: Answer\n        customRun:\n          prompt: Say stored edge pong\n',
  }),
  'edge-library-neighbor-write': fileCall('write', {
    path: `/home/po/.po/workflows/host/${STORED_WORKFLOW_NEIGHBOR}`,
    content: 'name: Neighbor\njobs: {}\n',
  }),
  'edge-read-proof': fileCall('read', { path: '/workspace/tool-proof.txt' }),
  // Inline subagents only read; a named agent the workspace declares may write.
  'edge-writer-seed': fileCall('write', {
    path: '/workspace/.pi/agents/edge-writer.md',
    content: '---\nname: edge-writer\ndescription: Writes a note.\ntools: write\n---\nWrite the note.\n',
  }),
  'edge-writer-proof': teamStart({ agent: 'edge-writer', task: 'edge-child-write' }),
  // The stub swaps in the artifact folder the child's own prompt declares.
  'edge-child-write': fileCall('write', { path: 'ARTIFACT_FOLDER/child-notes.md', content: 'written by the subagent' }),
  'edge-image-proof': fileCall('read', { path: '/workspace/pixel.png' }),
  'edge-grep-proof': fileCall('grep', { path: '/workspace', pattern: 'two' }),
  'edge-artifact-proof': fileCall('write', {
    path: '/home/po/.po/agent/po-artifacts/artifact-session/reports/notes.md',
    content: 'kept in the bucket',
  }),
  'edge-bash-proof': { name: 'bash', input: { command: ['true'] } },
  'edge-help-proof': { name: 'help_status', input: {} },
  // The child's task names edge-read-proof, so the child's own model asks for that read.
  'edge-subagent-proof': teamStart({
    agent: 'edge-reader',
    task: 'edge-read-proof edge-subagent-task',
    inlineAgent: { systemPrompt: 'Read the file you are given.', tools: ['read'] },
  }),
  'edge-forker-seed': fileCall('write', {
    path: '/workspace/.pi/agents/edge-forker.md',
    content:
      '---\nname: edge-forker\ndescription: Forks the parent context.\ndefaultContext: fork\n---\nContinue the work.\n',
  }),
  'edge-fork-proof': teamStart({ agent: 'edge-forker', task: 'edge-fork-task' }),
  // A two-step agent workflow; the stub answers its second step only after the test restarts the object.
  'edge-restart-seed': fileCall('write', {
    path: '/workspace/restart.yml',
    content:
      'name: Restart proof\nrunConfig:\n  preset: default\njobs:\n  work:\n    steps:\n      - name: Quick\n        customRun:\n          prompt: edge-restart-quick\n      - name: Slow\n        customRun:\n          prompt: edge-restart-slow\n',
  }),
  // A one-step workflow whose agent makes the gated probe call, so the step waits on the person.
  'edge-park-seed': fileCall('write', {
    path: '/workspace/park.yml',
    content:
      'name: Park proof\nrunConfig:\n  preset: default\njobs:\n  work:\n    steps:\n      - name: Ask\n        customRun:\n          prompt: edge-gated-proof\n',
  }),
};
/** Test-build subagent lifetime, standing in for six hours. */
const SUBAGENT_TEST_LIFETIME_MS = 25_000;
/** Long enough that the restart test evicts the session while this step's model call is still open. */
const SLOW_STEP_MS = 90_000;
const completionBodies: string[] = [];

let stub: Server;
let completions = 0;
let identityCode = '';
let server: TestHarness;
let unconfigured: TestHarness;
let providerVars: Record<string, string>;
/** Open connections. Disposing one also closes its socket, as a closed page does, so the session sees it leave. */
const clients: { dispose(): void }[] = [];
type HarnessSocket = NonNullable<Awaited<ReturnType<TestHarness['fetch']>>['webSocket']>;

function harness(vars: Record<string, string>, configPath = 'wrangler.jsonc'): TestHarness {
  return createTestHarness({ root: TEST_ROOT, workers: [{ configPath, vars }] });
}

beforeAll(async () => {
  await build({
    ...workerBuild,
    cwd: ROOT,
    config: false,
    outDir: TEST_ROOT,
    logLevel: 'silent',
    plugins: [
      workerBuild.plugins,
      ownerRestartPlugin,
      {
        name: 'test-only-approval-contributor',
        async transform(code, id) {
          // A JSON-only local AI placeholder exercises the binding gate; inference is always fake.
          if (id.endsWith('/src/composition/voiceSpeech.ts')) {
            const marker = '  const { inFlight, roleSignal } = state;';
            if (!code.includes(marker))
              throw new Error('Cannot install the test-only Workers AI fake. Refusing billed calls.');
            return code.replace(
              marker,
              `  ai = { run: async (model: string) => model.includes('whisper') ? Response.json({ text: 'edge fake transcript' }) : new Response(new Uint8Array([0, 0])) } as unknown as Pick<Ai, 'run'>;\n${marker}`,
            );
          }
          if (id === 'virtual:po-server-packages') {
            const dbProbe = importLiteral(resolve(import.meta.dirname, 'fixtures/dbProbe.ts'));
            return code.replace(
              'export default {',
              [
                'export default {',
                `  '@po-test/edge-approval-probe': () => import(${importLiteral(resolve(import.meta.dirname, 'fixtures/approvalProbe.ts'))}),`,
                `  '@po-test/edge-db-probe': Object.assign(() => import(${dbProbe}), {
                  migrations: JSON.parse(decodeURIComponent("${encodeURIComponent(JSON.stringify(await probeManifest(DB_PROBE, dbProbeStatements, ['probe'])))}")),
                  loadMigrations: async () => ({ default: await (await import(${dbProbe})).migrations() }),
                  loadModels: async () => ({ default: (await import(${dbProbe})).models })
                }),`,
              ].join('\n'),
            );
          }
          if (id.endsWith('/src/composition/poOwnerObject.ts')) {
            // Expose the trusted binding only in this build. Hosted proof admission is tested by OrgCalendarOwner.
            return code
              .replace('  protected async calendarMachineCall(', '  async calendarMachineCall(')
              .replace('  protected async calendarWorker(', '  async calendarWorker(')
              .replace(
                '// Bearer sessions have no recorded federation principal.',
                `if (_caller.org === 'calendar-test') return {
                  hostId: _caller.sessionId, sessionId: _caller.sessionId, workspaceId: _caller.workspaceId,
                  setupDigest: _setupDigest, enrollmentGeneration: 1,
                  principal: { issuer: 'https://po.test', subject: 'ada' },
                };
                // Bearer sessions have no recorded federation principal.`,
              )
              .replace(
                '  override async alarm()',
                '  async testCalendarTick(): Promise<void> { await this.alarm(); }\n  async testCalendarRestart(): Promise<void> { this.ctx.abort("Calendar test restart"); }\n  override async alarm()',
              );
          }
          if (id.endsWith('/src/composition/poSessionObject.ts')) {
            const marker = '  /** Binding-only purge for a bearer-mode session';
            const admission =
              'protected async sessionHasNoProfile(_workspaceId: string, _sessionId: string): Promise<boolean> {\n    return false;';
            if (!code.includes(marker) || !code.includes(admission))
              throw new Error('Cannot install test-only session hooks.');
            // Local substitute for the hosted directory's admitted None. Other bearer sessions keep normal behavior.
            return code
              .replace(
                admission,
                admission.replace(
                  'return false;',
                  `return ${JSON.stringify(NO_PROFILE_SESSIONS)}.includes(_sessionId);`,
                ),
              )
              .replace(
                marker,
                `  async testMigrations(lose:boolean) { return (await import('../../tests/fixtures/migrationProbe')).migrationProbe(this.ctx,lose); }
  private readonly restartInstance = crypto.randomUUID();
  async testInstance() { return this.restartInstance; }
  async testRestart(): Promise<void> {\n    this.ctx.abort(new Error('test restart'));\n  }\n\n${marker}`,
              );
          }
          if (id.endsWith('/src/composition/subagents.ts')) {
            const marker = 'export const SUBAGENT_LIFETIME_MS = 6 * 60 * 60_000;';
            if (!code.includes(marker)) throw new Error('Cannot shorten the subagent lifetime for the test build.');
            return code.replace(marker, `export const SUBAGENT_LIFETIME_MS = ${SUBAGENT_TEST_LIFETIME_MS};`);
          }
          return undefined;
        },
      },
    ],
  });
  writeFileSync(
    join(TEST_ROOT, 'wrangler.jsonc'),
    readFileSync(resolve(ROOT, 'wrangler.jsonc'), 'utf8')
      .replace('"main": "dist/worker.js"', `"main": ${JSON.stringify(join(TEST_ROOT, 'worker.js'))}`)
      .replace('"directory": "dist/assets"', `"directory": ${JSON.stringify(join(TEST_ROOT, 'assets'))}`)
      // Even an unused Workers AI binding opens a billed remote preview at harness startup.
      .replace('"ai": { "binding": "AI" },', '"vars": { "AI": {} },'),
  );
  writeFileSync(
    join(TEST_ROOT, 'wrangler.no-ai.jsonc'),
    readFileSync(join(TEST_ROOT, 'wrangler.jsonc'), 'utf8').replace('"vars": { "AI": {} },', ''),
  );
  writeFileSync(
    join(TEST_ROOT, 'wrangler.artifacts.jsonc'),
    readFileSync(join(TEST_ROOT, 'wrangler.jsonc'), 'utf8').replace(
      '"vars": { "AI": {} },',
      '"vars": { "AI": {} }, "r2_buckets": [{ "binding": "PO_ARTIFACTS", "bucket_name": "po-artifacts-test" }],',
    ),
  );
  mkdirSync(join(TEST_ROOT, 'assets'), { recursive: true });
  // The provider requests deterministic exec bodies, otherwise it streams REPLY in two chunks.
  stub = createServer((_req, res) => {
    if (_req.url?.endsWith('/messages/send')) {
      let body = '';
      _req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      _req.on('end', () => {
        const { bodyText } = JSON.parse(body) as { bodyText: string };
        identityCode = /\b\d{6}\b/.exec(bodyText)?.[0] ?? bodyText;
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end('{}');
      });
      return;
    }
    let body = '';
    _req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    _req.on('end', () => {
      completions += 1;
      completionBodies.push(body);
      const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
      // Pi sends Plan's synthetic state reminder as a user message. It is not a scripted prompt.
      const latest = messages
        .reverse()
        .find(
          ({ role, content }) =>
            role !== 'user' || !JSON.stringify(content).includes('<system-reminder>\\nPlan mode is '),
        );
      const script =
        latest?.role === 'user'
          ? Object.entries(SCRIPTS).find(([name]) => JSON.stringify(latest.content).includes(name))?.[1]
          : undefined;
      const requestedTool =
        latest?.role === 'user'
          ? Object.entries(TOOL_CALLS).find(([name]) =>
              // The parent's roster reminder also mentions the child's task.
              name === 'edge-child-write' ? latest.content === name : JSON.stringify(latest.content).includes(name),
            )?.[1]
          : undefined;
      const toolCall = script ? { name: 'exec', input: { code: script } } : requestedTool;
      const artifactFolder = /Session artifact folder: ([^\s\\"]+)/u.exec(body)?.[1] ?? 'ARTIFACT_FOLDER';
      // A subagent's model answers slowly, as a real one does: its prompt must wait for the turn, not for admission.
      const respond = () => {
        // A restarted session closed its open model call; nothing reads this answer.
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: object, finish: string | null = null) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'stub-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        if (toolCall) {
          res.write(
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `exec-${completions}`,
                  type: 'function',
                  function: {
                    name: toolCall.name,
                    arguments: JSON.stringify(toolCall.input).replace('ARTIFACT_FOLDER', artifactFolder),
                  },
                },
              ],
            }),
          );
          res.write(chunk({}, 'tool_calls'));
        } else {
          // The subagent answers with its own text, so the parent's record of the run shows it came back.
          const reply = body.includes('edge-subagent-task') ? SUBAGENT_REPLY : REPLY;
          res.write(chunk({ role: 'assistant', content: reply.slice(0, 5) }));
          res.write(chunk({ content: reply.slice(5) }));
          res.write(chunk({}, 'stop'));
        }
        res.end('data: [DONE]\n\n');
      };
      const slowStep = latest?.role === 'user' && JSON.stringify(latest.content).includes('edge-restart-slow');
      setTimeout(respond, slowStep ? SLOW_STEP_MS : body.includes('edge-subagent-task') ? 3_000 : 0);
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  providerVars = {
    PO_ATTACH_TOKEN: TOKEN,
    PO_IDENTITY_ISSUER: 'http://localhost:3000',
    PO_IDENTITY_JWT_KEY_WRAP: 'worker-test-identity-wrap-secret-0123456789',
    PO_UNSENDBOX_ENDPOINT: origin,
    PO_UNSENDBOX_ORGANIZATION_ID: 'test-org',
    PO_UNSENDBOX_API_KEY: 'fake-key',
    PO_UNSENDBOX_FROM: 'po@example.com',
    PO_DEFAULT_PROVIDER: 'stub',
    PO_DEFAULT_MODEL: 'stub-model',
    PO_PROVIDER_BASE_URL: `${origin}/v1`,
    // Moved once into the owner's sealed store, which needs the wrapping secret.
    PO_PROVIDER_API_KEY: 'stub-key',
    PO_ORG_KEY_WRAP: 'worker-test-provider-wrap-secret-0123456789',
    PO_VAULT_KEY: 'd29ya2VyLXRlc3QtcG8tdmF1bHQta2V5LTAxMjM0NTY=',
    PO_SELF_HOST_ORIGIN: 'https://po.test',
    PO_CLOUD_MCP: 'on',
  };
  server = harness(providerVars);
  unconfigured = harness({});
  await Promise.all([server.listen(), unconfigured.listen()]);
});

afterEach(({ task }) => {
  if (task.result?.state !== 'fail') return;
  for (const log of server?.getLogs() ?? []) {
    if ((log.level === 'error' || log.level === 'warn') && !/Bearer |clientSecret|authorization/i.test(log.message))
      console.error('[workerd]', log.message.slice(0, 2000));
  }
});

afterAll(async () => {
  for (const client of clients) client.dispose();
  await Promise.all([server?.close(), unconfigured?.close()]);
  stub?.close();
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

const upgrade = (authorization?: string) => ({
  headers: { upgrade: 'websocket', ...(authorization === undefined ? {} : { authorization }) },
});

// Live RPC references can prevent idle eviction. Verify a real cold instance even when
// the test proxy reports the aborted RPC as a decoding error instead of the abort reason.
async function restartSession(id: string, workspace = 'ws') {
  const sessions = ((await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace }).PO_SESSIONS;
  const target = () =>
    sessions.get(sessions.idFromName(`${workspace}/${id}`)) as unknown as {
      testInstance(): Promise<string>;
      testRestart(): Promise<void>;
    };
  const before = await target().testInstance();
  await expect(target().testRestart()).rejects.toThrow();
  expect(await target().testInstance()).not.toBe(before);
}

async function connect(sessionId: string): Promise<ProtocolClient> {
  return (await connectSocket(sessionId)).client;
}

async function connectSocket(
  sessionId: string,
  target = server,
  workspace = 'ws',
): Promise<{ client: ProtocolClient; socket: HarnessSocket }> {
  const response = await target.fetch(
    `/api/workspaces/${workspace}/sessions/${sessionId}/ws`,
    upgrade(`Bearer ${TOKEN}`),
  );
  if (response.status !== 101) throw new Error(`upgrade refused: ${response.status} ${await response.text()}`);
  const socket = response.webSocket!;
  socket.accept();
  const client = createProtocolClient({ openLink: async () => webSocketLink(socket as unknown as WebSocketLike) });
  clients.push({
    dispose: () => {
      client.dispose();
      try {
        socket.close(1000, 'test done');
      } catch (error) {
        // Miniflare throws on a second close if client disposal already closed the socket.
        if (!(error instanceof TypeError && error.message === 'WebSocket already closed')) throw error;
      }
    },
  });
  await client.connect();
  return { client, socket };
}

async function executeToolPrompt(
  sessionId: string,
  prompt: string,
  toolName = 'exec',
  expectedError = false,
  workspace = 'ws',
) {
  const client = (await connectSocket(sessionId, server, workspace)).client;
  const session = await client.get(PoSessionContract, { sessionId });
  const before = await session.readTranscriptPage({});
  const previousIds = new Set(before.entries.map((entry) => (entry as { id: string }).id));
  await session.prompt({ text: prompt, waitFor: 'settled' });
  const page = await session.readTranscriptPage({});
  session.release();
  const result = page.entries
    .filter((entry) => !previousIds.has((entry as { id: string }).id))
    .map((entry) => (entry as { message?: PoHeadlessToolResult & { role: string; toolName: string } }).message)
    .reverse()
    .find((message) => message?.role === 'toolResult' && message.toolName === toolName);
  expect(result).toBeDefined();
  if (expectedError) expect(result?.isError, JSON.stringify(result)).toBe(true);
  else expect(result?.isError, JSON.stringify(result)).not.toBe(true);
  return result!;
}

function returned(result: PoHeadlessToolResult): unknown {
  const content = result.content.find((part) => part.type === 'text');
  expect(content?.type).toBe('text');
  return JSON.parse(content!.type === 'text' ? content!.text : 'null');
}

describe('T-auth', () => {
  it('serves identity without an attach token, but no other new path bypasses the gate', async () => {
    const post = (path: string, body: unknown, cookie = '') =>
      server.fetch(`/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', cookie },
        body: JSON.stringify(body),
      });
    const sent = await post('email-otp/send-verification-otp', { email: 'worker@example.com', type: 'sign-in' });
    expect(sent.status, await sent.text()).toBe(200);
    expect(identityCode).toMatch(/^\d{6}$/);
    const signedIn = await post('sign-in/email-otp', {
      email: 'worker@example.com',
      otp: identityCode,
      name: 'Worker',
    });
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    const { user } = (await signedIn.json()) as { user: { id: string } };
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const orgResponse = await post('personal-org', {}, cookie);
    const { organizationId: org } = (await orgResponse.json()) as { organizationId: string };
    expect(orgResponse.status).toBe(200);
    expect((await post('identity-token', { org, deviceId: 'phone' }, cookie)).status).toBe(401);
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const proof = (action: string, offset = 0): IdentityProof => {
      // One clock read: two can straddle a millisecond and overshoot the 60 s maximum the issuer enforces.
      const issuedAt = Date.now() + offset;
      const payload = {
        deviceId: 'phone',
        org,
        publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: crypto.randomUUID(),
        signature: '',
      };
      payload.signature = sign(
        'sha256',
        attestationBytes('po/identity-mint/v1', identityProofFields('http://localhost:3000', user.id, action, payload)),
        { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
      return payload;
    };
    const enrolled = await post('devices/enroll', proof('enroll'), cookie);
    expect(enrolled.status, await enrolled.text()).toBe(200);
    expect((await post('identity-token', proof('mint', -31_000), cookie)).status).toBe(401);
    expect((await post('identity-token', proof('mint', -61_000), cookie)).status).toBe(401);
    const minted = await post('identity-token', proof('mint'), cookie);
    expect(minted.status, await minted.clone().text()).toBe(200);
    expect(await minted.json()).toMatchObject({ token: expect.any(String) });
    const jwks = await server.fetch('/api/auth/jwks');
    expect(jwks.status, await jwks.clone().text()).toBe(200);
    expect(await jwks.json()).toMatchObject({ keys: [expect.objectContaining({ kty: 'EC' })] });
    for (const path of ['/api/auth', '/api/authentic/jwks', '/api/workspaces', '/anything'])
      expect((await server.fetch(path)).status).toBe(401);
  });

  it('answers /healthz without a token or secrets, and only for GET', async () => {
    for (const target of [server, unconfigured]) {
      const health = await target.fetch('/healthz');
      expect(health.status).toBe(200);
      expect(await health.text()).toBe('ok');
    }
    expect((await server.fetch('/healthz', { method: 'POST' })).status).toBe(401);
  });

  it('answers 503 when the token secret is missing', async () => {
    expect((await unconfigured.fetch('/api/workspaces/ws/sessions/a/ws', upgrade(`Bearer ${TOKEN}`))).status).toBe(503);
  });

  it('answers 401 for a wrong or absent token', async () => {
    expect((await server.fetch('/api/workspaces/ws/sessions/a/ws', upgrade('Bearer wrong'))).status).toBe(401);
    expect((await server.fetch('/api/workspaces/ws/sessions/a/ws', upgrade())).status).toBe(401);
  });

  it('rejects a query-string token, even the right one', async () => {
    expect((await server.fetch(`/api/workspaces/ws/sessions/a/ws?token=${TOKEN}`, upgrade())).status).toBe(401);
    expect(
      (await server.fetch(`/api/workspaces/ws/sessions/a/ws?token=${TOKEN}`, upgrade(`Bearer ${TOKEN}`))).status,
    ).toBe(401);
  });
});

// Settling a slash command does not settle its queued mode switch.
async function expectModeSwitch(session: SessionRef, mode: string[]) {
  await expect
    .poll(
      () => session.state.value?.presentation?.projections.find(({ frame }) => frame.type === 'settings_switch')?.frame,
    )
    .toMatchObject({ settingsSwitch: { phase: 'complete', to: { mode } } });
}

it('upgrades a legacy owner without granting access and preserves independent session epochs across eviction', async ({
  onTestFinished,
}) => {
  // Keep RPC stubs inside workerd so the test process cannot pin the owner across eviction.
  const target = harness(providerVars);
  onTestFinished(() => target.close());
  await target.listen();
  const worker = target.getWorker();
  const name = 'owner';
  const activate = async () => {
    const response = await target.fetch('https://po.test/api/workspaces', {
      headers: { authorization: 'Bearer ' + TOKEN },
    });
    expect(response.status).toBe(200);
    const { workspaces } = (await response.json()) as { workspaces: { id: string; name: string }[] };
    return workspaces.map(({ id, name }) => ({ id, name }));
  };
  const store = await worker.getDurableObjectStorage('PoOwnerObject', { name });
  // Recreate the pre-upgrade owner schema, then cold start the current constructor.
  await activate();
  await store.exec('DROP TABLE po_host_access_epochs');
  await store.exec("INSERT INTO owner_workspaces VALUES ('old', 'Original')");
  await worker.evictDurableObject('PoOwnerObject', { name });
  expect(await activate()).toContainEqual({ id: 'old', name: 'Original' });
  expect(await store.exec('SELECT * FROM po_host_access_epochs')).toEqual([]);
  await store.exec(
    "INSERT INTO po_host_access_epochs VALUES ('main', 'ada', 2), ('child', 'ada', 4), ('main', 'sam', 7)",
  );
  await worker.evictDurableObject('PoOwnerObject', { name });
  expect(await activate()).toContainEqual({ id: 'old', name: 'Original' });
  expect(await store.exec('SELECT * FROM po_host_access_epochs ORDER BY session_id, actor_id')).toEqual([
    { session_id: 'child', actor_id: 'ada', access_epoch: 4 },
    { session_id: 'main', actor_id: 'ada', access_epoch: 2 },
    { session_id: 'main', actor_id: 'sam', access_epoch: 7 },
  ]);
});

describe('session', () => {
  const sessionId = 'proof-session';

  it('mounts the durable Approval root through the stock session composition', async () => {
    const client = await connect('approval-session');
    const hub = await client.get(PoHubContract, {});
    expect(
      await hub.invoke({ mount: { scope: 'host' }, service: 'approval', method: 'snapshot', input: { offset: 0 } }),
    ).toEqual({ cards: [], nextOffset: null });
    const storage = await server
      .getWorker()
      .getDurableObjectStorage('PoSessionObject', { name: 'ws/approval-session' });
    const columns = await storage.exec(`PRAGMA table_info(${approval}_requests)`);
    expect(columns.map((column) => column.name)).toContain('input_json');
    expect(columns.map((column) => column.name)).toContain('revision');
    hub.release();
  });

  it.each([true, false])('revalidates the cold DB before forward SQL (dependency lost: %s)', async (lose) => {
    const sessions = ((await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace }).PO_SESSIONS;
    const name = 'ws/edge-forward-' + lose;
    const target = sessions.get(sessions.idFromName(name)) as unknown as {
      testMigrations(lose: boolean): Promise<unknown>;
    };
    const result = await target.testMigrations(lose);
    expect(result).toEqual({
      events: lose ? ['old', 'retire:before-sql', 'old'] : ['old', 'retire:before-sql', 'new:after-sql'],
      failures: [
        {
          reason: lose ? 'pre_sql_dependency_lost' : 'forward_migration_barrier',
          previous: lose ? 'restored' : 'lost',
        },
      ],
    });
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name });
    expect(await storage.exec(`SELECT version FROM ${approval}_migrations`)).toEqual([{ version: 1 }]);
    expect(await storage.exec(`SELECT version FROM ${wake}_migrations`)).toEqual([{ version: 1 }]);
    expect(await storage.exec(`SELECT name FROM sqlite_master WHERE name='${forward}_marker'`)).toEqual(
      lose ? [] : [{ name: `${forward}_marker` }],
    );
  });

  it('serves the global po/db to session packages over the object SQL storage', async () => {
    const client = await connect('db-session');
    const session = await client.get(PoSessionContract, { sessionId: 'db-session' });
    expect((await session.getState()).sessionId).toBe('db-session');
    session.release();
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: 'ws/db-session' });
    // The root writes into STRICT tables created by its declaration, not by the root itself.
    await expect
      .poll(() => storage.exec(`SELECT session_id FROM ${probePrefix}_sessions`))
      .toEqual([{ session_id: 'db-session' }]);
    expect(await storage.exec(`SELECT version FROM ${wake}_migrations`)).toEqual([{ version: 1 }]);
    expect(await storage.exec(`SELECT version FROM ${probePrefix}_migrations`)).toEqual([{ version: 1 }]);
    expect(await storage.exec(`SELECT count(*) AS n FROM ${probePrefix}_batch`)).toEqual([{ n: 101 }]);
    const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    expect(await owner.exec("SELECT name FROM sqlite_master WHERE name = 'po_db_namespaces'")).toEqual([
      { name: 'po_db_namespaces' },
    ]);
    expect(await owner.exec(`SELECT name FROM sqlite_master WHERE name LIKE '${probePrefix}_%'`)).toEqual([]);
  });

  it('runs the stock exec tool through the real QuickJS isolate', async () => {
    expect(returned(await executeToolPrompt('exec-session', 'edge-exec-proof'))).toBe(42);
  });

  it('limits Tasks to the selected chat preset across cold reopen', async () => {
    const headers = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
    const path = '/api/settings/presets';
    const create = async (preset: string, layers: string[]) => {
      const { hash } = (await (await server.fetch(path, { headers })).json()) as { hash: string };
      const saved = await server.fetch(path + '/create', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          scope: 'host',
          name: preset,
          description: 'Chat fixture',
          layers: [],
          expectedHash: hash,
        }),
      });
      expect(saved.status, await saved.clone().text()).toBe(200);
      if (layers.length) {
        const installed = await server.fetch('/api/plugins/marketplace/installs', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            layer: layers[0],
            scope: 'host',
            name: preset,
            expectedHash: ((await saved.json()) as { hash: string }).hash,
          }),
        });
        expect(installed.status, await installed.clone().text()).toBe(200);
      }
      const chat = await server.fetch('/api/workspaces/default/sessions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ selection: { preset } }),
      });
      expect(chat.ok, await chat.clone().text()).toBe(true);
      return ((await chat.json()) as { sessionId: string }).sessionId;
    };
    const selected = await create('with-tasks', ['task']);
    const control = await create('without-tasks', []);
    expect(selected).not.toBe(control);
    const view = (await (await server.fetch(path, { headers })).json()) as {
      presets: { name: string; layers: { name: string }[] }[];
    };
    expect(view.presets.filter((p) => p.layers.some((layer) => layer.name === 'task')).map((p) => p.name)).toEqual([
      'with-tasks',
    ]);
    SCRIPTS['edge-preset-proof'] = 'return typeof tasks === "undefined" ? null : await tasks.snapshot();';
    try {
      for (const cold of [false, true]) {
        if (cold) {
          for (const client of clients.splice(0)) client.dispose();
          await restartSession(selected, 'default');
          await restartSession(control, 'default');
        }
        const enabled = returned(await executeToolPrompt(selected, 'edge-preset-proof', 'exec', false, 'default'));
        const disabled = returned(await executeToolPrompt(control, 'edge-preset-proof', 'exec', false, 'default'));
        expect.soft({ cold, enabled, disabled }).toMatchObject({ cold, enabled: { tasks: [] }, disabled: null });
      }
    } finally {
      delete SCRIPTS['edge-preset-proof'];
    }
  });

  it('persists Tasks CRUD across object eviction, isolates sessions and publishes the mounted graph', async () => {
    const id = 'task-durability-session';
    const scripts = {
      // The isolate receives compact write receipts. Read the persisted graph explicitly.
      'edge-tasks-create':
        'await tasks.upsert([{ subject: "workerd task marker" }]); return { document: await tasks.snapshot() };',
      'edge-tasks-snapshot': 'return await tasks.snapshot();',
      'edge-tasks-complete': `await tasks.upsert([{ id: 1, status: 'in_progress' }]);
await tasks.upsert([{ id: 1, status: 'completed' }]); return { document: await tasks.snapshot() };`,
      'edge-tasks-delete': 'await tasks.delete(1); return { document: await tasks.snapshot() };',
    };
    Object.assign(SCRIPTS, scripts);
    try {
      // Tasks is a selectable plugin. Admit it through the same owner preset API the UI uses.
      const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
      const presets = await server.fetch('/api/settings/presets', { headers });
      expect(presets.status).toBe(200);
      const { hash } = (await presets.json()) as { hash: string };
      const activated = await server.fetch('/api/plugins/marketplace/installs', {
        method: 'POST',
        headers,
        body: JSON.stringify({ layer: 'task', scope: 'host', name: '', expectedHash: hash }),
      });
      expect(activated.status, await activated.clone().text()).toBe(200);
      const initial = await connect(id);
      const taskSession = await initial.get(PoSessionContract, { sessionId: id });
      const commands = (await taskSession.getCommands()).map(({ name }) => name);
      taskSession.release();
      expect(commands).toContain('tasks');
      expect(returned(await executeToolPrompt(id, 'edge-tasks-create'))).toMatchObject({
        document: { tasks: [{ id: 1, subject: 'workerd task marker', status: 'pending' }] },
      });
      expect(returned(await executeToolPrompt('task-isolated-session', 'edge-tasks-snapshot'))).toMatchObject({
        tasks: [],
      });
      const viewer = await connect(id);
      const graph = await viewer.get(PoChannelsContract, { sessionId: id });
      await expect
        .poll(() => graph.latest.value.task_graph)
        .toMatchObject({
          tasks: [{ id: 1, subject: 'workerd task marker', status: 'pending' }],
        });
      expect(returned(await executeToolPrompt(id, 'edge-tasks-complete'))).toMatchObject({
        document: { tasks: [{ id: 1, status: 'completed' }] },
      });
      await expect.poll(() => graph.latest.value.task_graph).toMatchObject({ tasks: [{ id: 1, status: 'completed' }] });
      graph.release();
      for (const client of clients.splice(0)) client.dispose();
      await new Promise((resolve) => setTimeout(resolve, LINGER_MS + 1_000));
      // Keep the idle-release diagnostic before forcing the cold restart.
      const failure = `[po-session ${id}] Idle release failed:`;
      expect(server.getLogs().filter(({ message }) => message.includes(failure))).toEqual([]);
      await restartSession(id);
      expect(returned(await executeToolPrompt(id, 'edge-tasks-snapshot'))).toMatchObject({
        tasks: [{ id: 1, subject: 'workerd task marker', status: 'completed' }],
      });
      const reopened = await connect(id);
      const restoredGraph = await reopened.get(PoChannelsContract, { sessionId: id });
      await expect
        .poll(() => restoredGraph.latest.value.task_graph)
        .toMatchObject({
          tasks: [{ id: 1, subject: 'workerd task marker', status: 'completed' }],
        });
      expect(returned(await executeToolPrompt(id, 'edge-tasks-delete'))).toMatchObject({
        document: { tasks: [{ id: 1, status: 'deleted' }] },
      });
      await expect.poll(() => restoredGraph.latest.value.task_graph).toMatchObject({ tasks: [] });
      restoredGraph.release();
      expect(returned(await executeToolPrompt('task-isolated-session', 'edge-tasks-snapshot'))).toMatchObject({
        tasks: [],
      });
    } finally {
      for (const name of Object.keys(scripts)) delete SCRIPTS[name];
    }
  });

  it('scaffolds a Po plugin from bundled templates into the session filesystem', async () => {
    const result = returned(await executeToolPrompt('scaffold-session', 'edge-scaffold-proof')) as {
      previewed: number;
      created: number;
      secondPreviewError: string;
    };
    expect(result.created).toBeGreaterThan(10);
    expect(result.previewed).toBe(result.created);
    expect(result.secondPreviewError).toContain('scaffold_target_exists');
  });

  it(
    'persists a pending member across eviction, then runs only its saved call and delivers the result',
    { timeout: 180_000 },
    async () => {
      const id = 'gated-session';
      const pending = await executeToolPrompt(id, 'edge-gated-proof');
      const caught = returned(pending) as { name: string; approvalId: string; continued: boolean };
      expect(caught).toEqual({ name: 'ApprovalPendingError', approvalId: expect.any(String), continued: true });
      expect(pending.details).toMatchObject({ approvals: [{ approvalId: caught.approvalId, name: 'edgeProbe.send' }] });
      expect(returned(await executeToolPrompt(id, 'edge-inspect-proof'))).toEqual({ scripts: 1, calls: 0 });
      let client = await connect(id);
      let hub = await client.get(PoHubContract, {});
      await expect.poll(() => hub.sessions.value[id]?.pendingApprovalCount).toBe(1);
      // The session reports it to its owner, whose session list feeds the cockpit's badges and alerts.
      const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
      const attention = () =>
        owner.exec('SELECT approvals, awaiting FROM owner_session_attention WHERE session = ?', id);
      await expect.poll(attention).toEqual([{ approvals: 1, awaiting: 0 }]);
      const snapshot = await hub.invoke({
        mount: { scope: 'host' },
        service: 'approval',
        method: 'snapshot',
        input: { offset: 0 },
      });
      expect(snapshot).toMatchObject({ cards: [{ id: caught.approvalId, state: 'pending', revision: 1 }] });
      expect(JSON.stringify(snapshot)).not.toContain('saved-only');
      const foreign = await (await connect('other-approval-session')).get(PoHubContract, {});
      expect(
        await foreign.invoke({
          mount: { scope: 'host' },
          service: 'approval',
          method: 'snapshot',
          input: { offset: 0 },
        }),
      ).toMatchObject({ cards: [] });
      expect(
        await foreign.invoke({
          mount: { scope: 'host' },
          service: 'approval',
          method: 'decide',
          input: { sessionId: id, id: caught.approvalId, revision: 1, decision: 'approve' },
        }),
      ).toMatchObject({ ok: false });
      foreign.release();
      hub.release();
      for (const active of clients.splice(0)) active.dispose();
      await restartSession(id);
      client = await connect(id);
      hub = await client.get(PoHubContract, {});
      await expect.poll(() => hub.sessions.value[id]?.pendingApprovalCount).toBe(1);
      expect(
        await hub.invoke({ mount: { scope: 'host' }, service: 'approval', method: 'snapshot', input: { offset: 0 } }),
      ).toMatchObject({ cards: [{ id: caught.approvalId, state: 'pending', revision: 1 }] });
      const answer = {
        mount: { scope: 'host' as const },
        service: 'approval',
        method: 'decide',
        input: { sessionId: id, id: caught.approvalId, revision: 1, decision: 'approve' },
      };
      expect(await hub.invoke(answer)).toEqual({ ok: true });
      const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
      await expect
        .poll(() =>
          storage.exec(`SELECT state, reason, delivered_at FROM ${approval}_requests WHERE id = ?`, caught.approvalId),
        )
        .toEqual([{ state: 'succeeded', reason: null, delivered_at: expect.any(Number) }]);
      expect(await hub.invoke(answer)).toMatchObject({ ok: false });
      expect(returned(await executeToolPrompt(id, 'edge-inspect-proof'))).toEqual({
        scripts: 1,
        calls: 1,
        args: [['ann'], { note: 'saved-only' }],
      });
      const session = await client.get(PoSessionContract, { sessionId: id });
      const page = await session.readTranscriptPage({});
      expect(JSON.stringify(page.entries)).toContain(
        `The person approved edgeProbe.send (approval ${caught.approvalId}) and it ran.`,
      );
      await expect.poll(() => hub.sessions.value[id]?.pendingApprovalCount).toBeUndefined();
      await expect.poll(attention).toEqual([]);
      session.release();
      hub.release();
    },
  );

  it('asks again when a hook changes an approved replay, then runs only the newly approved arguments', async () => {
    const id = 'replay-patch-session'; // Matches the probe's REPLAY_PATCH_SESSION.
    const first = returned(await executeToolPrompt(id, 'edge-gated-proof')) as { approvalId: string };
    const client = await connect(id);
    const hub = await client.get(PoHubContract, {});
    const decide = (approvalId: string) =>
      hub.invoke({
        mount: { scope: 'host' },
        service: 'approval',
        method: 'decide',
        input: { sessionId: id, id: approvalId, revision: 1, decision: 'approve' },
      });
    const pendingCards = async () =>
      (
        (await hub.invoke({
          mount: { scope: 'host' },
          service: 'approval',
          method: 'snapshot',
          input: { offset: 0 },
        })) as { cards: { id: string; state: string; title?: string }[] }
      ).cards.filter(({ state }) => state === 'pending');
    expect(await decide(first.approvalId)).toEqual({ ok: true });
    await expect.poll(async () => (await pendingCards()).map(({ id: card }) => card)).not.toContain(first.approvalId);
    await expect.poll(async () => (await pendingCards()).length).toBe(1);
    const [second] = await pendingCards();
    expect(second?.title).toBe('Approve changed edgeProbe.send');
    expect(returned(await executeToolPrompt(id, 'edge-inspect-proof'))).toEqual({ scripts: 1, calls: 0 });
    expect(await decide(second!.id)).toEqual({ ok: true });
    await expect
      .poll(async () => returned(await executeToolPrompt(id, 'edge-inspect-proof')))
      .toEqual({ scripts: 1, calls: 1, args: [['ann'], { note: 'hook-changed' }] });
    hub.release();
  });
  it('T-boot: the hub lists the session and the session attaches', async () => {
    const client = await connect(sessionId);
    const hub = await client.get(PoHubContract, {});
    expect(Object.keys(hub.sessions.value)).toContain(sessionId);
    hub.release();
    const session = await client.get(PoSessionContract, { sessionId });
    expect((await session.getState()).sessionId).toBe(sessionId);
    session.release();
  });

  it('T-packages: composed foundation and default packages install in the session', async () => {
    const client = await connect(sessionId);
    const session = await client.get(PoSessionContract, { sessionId });
    const commands = (await session.getCommands()).map(({ name }) => name);
    expect(commands).toContain('notify');
    expect(commands).toContain('prompts');
    expect(commands).toContain('runners');
    session.release();
  });

  it('activates Help with diagnostics but no local reload capability', async () => {
    const id = 'mode-help-session';
    const client = await connect(id);
    const session = await client.get(PoSessionContract, { sessionId: id });
    const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    await owner.exec(
      'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
      id,
      'ws',
      id,
      new Date().toISOString(),
    );
    const catalog = async () => {
      const response = await server.fetch(`https://po.test/api/workspaces/ws/sessions/${id}/plugins/modes/current`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as { modes: { id: string; activation: string }[] };
    };
    await session.prompt({ text: '/mode help', waitFor: 'settled' });
    await expect
      .poll(async () => (await catalog()).modes)
      .toContainEqual(expect.objectContaining({ id: 'help', activation: 'active' }));
    const result = await executeToolPrompt(id, 'edge-help-proof', 'help_status');
    expect(JSON.stringify(result)).not.toContain('selfImprove');
    await session.prompt({ text: '/mode help', waitFor: 'settled' });
    await expect
      .poll(async () => (await catalog()).modes)
      .toContainEqual(expect.objectContaining({ id: 'help', activation: 'inactive' }));
    session.release();
  });

  it('gates saved Goal administration in Help and persists approved QuickJS writes', async () => {
    const id = 'goal-library-session';
    const scripts = {
      'edge-goals-visible': 'return { namespace: typeof goalAdmin };',
      'edge-goals-list': 'return await goalAdmin.list();',
      'edge-goals-add': `try {
  return await goalAdmin.add({ name: 'Edge proof', objective: 'Keep saved edge goals durable' });
} catch (error) { return { name: error.name, approvalId: error.approvalId }; }`,
      'edge-goals-remove': `try {
  return await goalAdmin.remove({ name: 'Edge proof' });
} catch (error) { return { name: error.name, approvalId: error.approvalId }; }`,
    };
    Object.assign(SCRIPTS, scripts);
    const client = await connect(id);
    const session = await client.get(PoSessionContract, { sessionId: id });
    const hub = await client.get(PoHubContract, {});
    try {
      const withoutHelp = completionBodies.length;
      expect(returned(await executeToolPrompt(id, 'edge-goals-visible'))).toEqual({ namespace: 'undefined' });
      expect(completionBodies.slice(withoutHelp).join('\n')).not.toContain('codemode-how-to-goal-admin');
      await session.prompt({ text: '/mode help', waitFor: 'settled' });
      const withHelp = completionBodies.length;
      expect(returned(await executeToolPrompt(id, 'edge-goals-list'))).toEqual([]);
      expect(completionBodies.slice(withHelp).join('\n')).toContain('codemode-how-to-goal-admin');
      const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
      const saved = () =>
        storage.exec(
          "SELECT CAST(content AS TEXT) AS text FROM po_fs_entries WHERE path = '/workspace/.po/goals.yaml'",
        );
      const approve = async (prompt: string, member: string) => {
        const result = await executeToolPrompt(id, prompt);
        const caught = returned(result) as { name: string; approvalId: string };
        expect(caught).toEqual({ name: 'ApprovalPendingError', approvalId: expect.any(String) });
        expect(result.details).toMatchObject({ approvals: [{ approvalId: caught.approvalId, name: member }] });
        expect(returned(await executeToolPrompt(id, 'edge-goals-list'))).toEqual(
          member === 'goalAdmin.add' ? [] : [{ name: 'Edge proof', objective: 'Keep saved edge goals durable' }],
        );
        const snapshot = (await hub.invoke({
          mount: { scope: 'host' },
          service: 'approval',
          method: 'snapshot',
          input: { offset: 0 },
        })) as { cards: { id: string; revision: number }[] };
        const card = snapshot.cards.find(({ id: approvalId }) => approvalId === caught.approvalId);
        expect(card).toBeDefined();
        expect(
          await hub.invoke({
            mount: { scope: 'host' },
            service: 'approval',
            method: 'decide',
            input: { sessionId: id, id: caught.approvalId, revision: card!.revision, decision: 'approve' },
          }),
        ).toEqual({ ok: true });
        await expect
          .poll(() => storage.exec(`SELECT state FROM ${approval}_requests WHERE id = ?`, caught.approvalId))
          .toEqual([{ state: 'succeeded' }]);
      };
      await approve('edge-goals-add', 'goalAdmin.add');
      expect(returned(await executeToolPrompt(id, 'edge-goals-list'))).toEqual([
        { name: 'Edge proof', objective: 'Keep saved edge goals durable' },
      ]);
      expect(JSON.stringify(await saved())).toContain('Keep saved edge goals durable');
      await session.prompt({ text: '/mode help', waitFor: 'settled' });
      expect(returned(await executeToolPrompt(id, 'edge-goals-visible'))).toEqual({ namespace: 'undefined' });
      expect(JSON.stringify(await saved())).toContain('Keep saved edge goals durable');
      const request = () =>
        session.state.value?.presentation?.projections.find(
          ({ frame }) => frame.type === 'extension_ui_request' && frame.title === 'Start: Objective',
        )?.frame;
      const previous = request()?.id;
      const starting = session.prompt({ text: '/mode goal start', waitFor: 'settled' });
      await expect
        .poll(() => {
          const frame = request();
          return frame?.method === 'select' && frame.id !== previous;
        })
        .toBe(true);
      const picker = request();
      expect(picker).toMatchObject({ options: expect.arrayContaining(['Edge proof']) });
      if (typeof picker?.id !== 'string') throw new Error('Goal start did not publish a saved-goal picker.');
      await session.extensionUiResponse({ id: picker.id, value: 'Edge proof' });
      await starting;
      await expectModeSwitch(session, ['goal']);
      await session.prompt({ text: '/goal stop', waitFor: 'settled' });
      await expectModeSwitch(session, []);
      expect(
        JSON.stringify(
          await storage.exec(
            "SELECT CAST(content AS TEXT) AS text FROM po_fs_entries WHERE path LIKE '/workspace/.po/goal-history/%.json'",
          ),
        ),
      ).toContain('Keep saved edge goals durable');
      const lastPicker = request()?.id;
      const custom = session.prompt({ text: '/mode goal start', waitFor: 'settled' });
      await expect
        .poll(() => {
          const frame = request();
          return frame?.method === 'select' && frame.id !== lastPicker;
        })
        .toBe(true);
      const customPicker = request();
      if (typeof customPicker?.id !== 'string') throw new Error('Goal restart did not publish a saved-goal picker.');
      const options = (customPicker as { options?: string[] }).options;
      const customOption = options?.find((option) => option.startsWith('Type a new '));
      if (!customOption) throw new Error('Goal picker did not offer a new objective.');
      await session.extensionUiResponse({ id: customPicker.id, value: customOption });
      await expect.poll(() => request()?.method).toBe('input');
      const input = request();
      if (typeof input?.id !== 'string') throw new Error('A new goal did not request an objective.');
      await session.extensionUiResponse({ id: input.id, value: 'Type a fresh edge goal' });
      await custom;
      await expectModeSwitch(session, ['goal']);
      await session.prompt({ text: '/goal stop', waitFor: 'settled' });
      await expectModeSwitch(session, []);
      expect(
        JSON.stringify(
          await storage.exec(
            "SELECT CAST(content AS TEXT) AS text FROM po_fs_entries WHERE path LIKE '/workspace/.po/goal-history/%.json'",
          ),
        ),
      ).toContain('Type a fresh edge goal');
      await session.prompt({ text: '/mode help', waitFor: 'settled' });
      await approve('edge-goals-remove', 'goalAdmin.remove');
      expect(returned(await executeToolPrompt(id, 'edge-goals-list'))).toEqual([]);
      expect(JSON.stringify(await saved())).not.toContain('Keep saved edge goals durable');
    } finally {
      hub.release();
      session.release();
      for (const name of Object.keys(scripts)) delete SCRIPTS[name];
    }
  });

  it('the Goal mode archives on stop without blocking session dispatch', { timeout: 15_000 }, async () => {
    const id = 'goal-history-session';
    const client = await connect(id);
    const session = await client.get(PoSessionContract, { sessionId: id });
    await session.prompt({ text: '/goal Keep edge history durable', waitFor: 'settled' });
    await expectModeSwitch(session, ['goal']);
    const stopped = session.prompt({ text: '/goal stop', waitFor: 'settled' });
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
    await expect
      .poll(async () =>
        JSON.stringify(
          await storage.exec(
            "SELECT CAST(content AS TEXT) AS text FROM po_fs_entries WHERE path LIKE '/workspace/.po/goal-history/%.json'",
          ),
        ),
      )
      .toContain('Keep edge history durable');
    await stopped;
    session.release();
  });

  it('modes persist Plan saves and Author replacements on workerd', async () => {
    const id = 'modes-session';
    await executeToolPrompt(id, 'edge-files-seed');
    const client = await connect(id);
    const session = await client.get(PoSessionContract, { sessionId: id });
    const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    await owner.exec(
      'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
      id,
      'ws',
      id,
      new Date().toISOString(),
    );
    const base = `https://po.test/api/workspaces/ws/sessions/${id}/plugins`;
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    // Drain even status-only responses so workerd can release the session before eviction.
    const request = async (
      path: string,
      init: { method?: string; body?: string; headers?: Record<string, string> } = {},
    ) => {
      const response = await server.fetch(`${base}/${path}`, { ...init, headers: { ...headers, ...init.headers } });
      const body = await response.arrayBuffer();
      const copied = new Headers();
      response.headers.forEach((value, key) => copied.append(key, value));
      return new Response(body.byteLength ? body : null, { status: response.status, headers: copied });
    };
    const context = await request('context/current');
    expect(context.status, await context.clone().text()).toBe(200);
    expect(await context.json()).toMatchObject({
      version: 1,
      revision: expect.any(Number),
      totalTokens: expect.any(Number),
    });
    const modes = (await (await request('modes/current')).json()) as { modes: { id: string }[] };
    expect(modes.modes.map(({ id: mode }) => mode)).toEqual(expect.arrayContaining(['help', 'goal', 'plan']));
    // Author is a foundation now, always on, so it is not a mode.
    expect(modes.modes.map(({ id: mode }) => mode)).not.toContain('author');
    expect(modes.modes.map(({ id: mode }) => mode)).not.toContain('voice-auto');

    const activatePlan = async () => {
      const request = () =>
        session.state.value?.presentation?.projections.find(
          ({ frame }) =>
            frame.type === 'extension_ui_request' && frame.method === 'select' && frame.title === 'Activate: Flavor',
        )?.frame;
      // An earlier activation's request can still be projected; answer only the new one.
      const previous = request()?.id;
      const activation = session.prompt({ text: '/mode plan activate', waitFor: 'settled' });
      await expect
        .poll(() => {
          const current = request()?.id;
          return typeof current === 'string' && current !== previous;
        })
        .toBe(true);
      const id = request()?.id;
      if (typeof id !== 'string') throw new Error('Plan activation did not publish a selection request.');
      await session.extensionUiResponse({ id, value: 'Normal' });
      await activation;
      await expectModeSwitch(session, ['plan', 'plan:normal']);
    };
    await activatePlan();
    await executeToolPrompt(id, 'edge-plan-proof');
    const current = await request('plans/current');
    expect(current.status, await current.clone().text()).toBe(200);
    const plan = (await current.json()) as { content: string; hash: string };
    expect(plan.content).toContain('# Edge plan');
    expect(
      (
        await request('plans/content', {
          method: 'PUT',
          body: JSON.stringify({ content: '# Saved edge plan', expectedHash: 'stale' }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request('plans/content', {
          method: 'PUT',
          body: JSON.stringify({ content: '# Saved edge plan', expectedHash: plan.hash }),
        })
      ).status,
    ).toBe(200);
    await session.prompt({ text: '/mode plan deactivate', waitFor: 'settled' });
    await expectModeSwitch(session, []);

    const file = await request('author/file?path=tool-proof.txt');
    expect(file.status, await file.clone().text()).toBe(200);
    expect(await file.text()).toBe('one\ntwo\n');
    const digest = file.headers.get('X-File-SHA256')!;
    const save = await request('author/file?path=tool-proof.txt', {
      method: 'PUT',
      headers: { 'X-Expected-SHA256': digest },
      body: 'saved by Author',
    });
    expect(save.status, await save.clone().text()).toBe(204);
    expect(
      (
        await request('author/file?path=tool-proof.txt', {
          method: 'PUT',
          headers: { 'X-Expected-SHA256': digest },
          body: 'stale',
        })
      ).status,
    ).toBe(409);
    expect((await request('author/file?path=../outside')).status).toBe(403);
    for (const format of ['pptx', 'xlsx']) {
      const invalidArchive = await request('author/documents/open', {
        method: 'POST',
        body: JSON.stringify({ path: 'tool-proof.txt', format }),
      });
      expect(invalidArchive.status, await invalidArchive.clone().text()).toBe(422);
      expect(await invalidArchive.json()).toEqual({ error: expect.stringMatching(/file format is not recognized/i) });
    }
    await activatePlan();
    session.release();
  });

  it.each([
    [false, undefined, false],
    [false, 'on', false],
    [true, undefined, false],
    [true, 'off', false],
    [true, 'invalid', false],
    [true, 'on', true],
  ] as const)(
    'the Voice mode gate uses binding=%s flag=%s before roots and selection',
    async (binding, flag, expected) => {
      const target = harness(
        { ...providerVars, ...(flag ? { PO_CLOUD_VOICE: flag } : {}) },
        binding ? 'wrangler.jsonc' : 'wrangler.no-ai.jsonc',
      );
      try {
        await target.listen();
        const id = 'voice-gate-session';
        const { client } = await connectSocket(id, target);
        const session = await client.get(PoSessionContract, { sessionId: id });
        await session.prompt({ text: 'initialize selection', waitFor: 'settled' });
        const owner = await target.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
        await owner.exec(
          'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
          id,
          'ws',
          id,
          new Date().toISOString(),
        );
        const headers = {
          authorization: `Bearer ${TOKEN}`,
          [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
            version: 1,
            deviceId: 'edge-test',
            instanceId: 'edge-instance',
            clientKind: 'web',
            deviceName: 'Edge test',
            nameUpdatedAt: 0,
          }),
        };
        const base = `https://po.test/api/workspaces/ws/sessions/${id}/plugins`;
        const catalog = await target.fetch(`${base}/modes/current`, { headers });
        expect(catalog.status, await catalog.clone().text()).toBe(200);
        const modes = (await catalog.json()) as { modes: { id: string }[] };
        expect(modes.modes.some((mode) => mode.id === 'voice-auto')).toBe(expected);
        const status = await target.fetch(`${base}/voice/status`, { headers });
        expect(status.status, await status.clone().text()).toBe(expected ? 200 : 404);
        if (expected) {
          expect(await status.json()).toMatchObject({ media: { realtime: false } });
          const transcription = await target.fetch(`${base}/voice-media/manual/transcribe`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'audio/webm', 'x-po-audio-duration-ms': '1000' },
            body: 'synthetic fixture',
          });
          expect(transcription.status, await transcription.clone().text()).toBe(200);
          expect(await transcription.json()).toMatchObject({ transcript: 'edge fake transcript' });
        }
        session.release();
        client.dispose();
      } finally {
        await target.close();
      }
    },
  );

  it('says a model is missing instead of crashing when no provider is connected', async () => {
    const { PO_PROVIDER_API_KEY: _key, ...withoutProvider } = providerVars;
    const target = harness(withoutProvider);
    try {
      await target.listen();
      const refused = await target.fetch('/api/workspaces/ws/sessions/no-model/ws', upgrade('Bearer ' + TOKEN));
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ code: 'model_unavailable' });
    } finally {
      await target.close();
    }
  });

  it('gives a session the page and browser namespaces when PO_CLOUD_WEB is on', async () => {
    const target = harness({ ...providerVars, PO_CLOUD_WEB: 'on' });
    try {
      await target.listen();
      const id = 'web-session';
      const { client } = await connectSocket(id, target);
      const session = await client.get(PoSessionContract, { sessionId: id });
      await session.prompt({ text: 'edge-web-proof', waitFor: 'settled' });
      const transcript = JSON.stringify((await session.readTranscriptPage({})).entries);
      session.release();
      client.dispose();
      expect(transcript).toContain(String.raw`\"page\": \"object\"`);
      expect(transcript).toContain(String.raw`\"browser\": \"object\"`);
    } finally {
      await target.close();
    }
  });

  it("keeps a writing subagent's artifacts in its parent's bucket folder", async () => {
    const target = harness(providerVars, 'wrangler.artifacts.jsonc');
    try {
      await target.listen();
      const id = 'writer-parent';
      const { client } = await connectSocket(id, target);
      const session = await client.get(PoSessionContract, { sessionId: id });
      await session.prompt({ text: 'edge-writer-seed', waitFor: 'settled' });
      await session.prompt({ text: 'edge-writer-proof', waitFor: 'settled' });
      session.release();
      // The child writes into the folder its own prompt declares, named after its run id, not the parent's.
      const childWrote = () =>
        completionBodies.some((body) =>
          /Successfully wrote \d+ bytes to \/home\/po\/\.po\/agent\/po-artifacts\/(?!writer-parent\/)[\w-]+\/child-notes\.md/u.test(
            body,
          ),
        );
      await expect.poll(childWrote, { timeout: 60_000 }).toBe(true);
      const writer = completionBodies.find(
        (body) => body.includes('"content":"edge-child-write"') && body.includes('Successfully wrote 23 bytes'),
      );
      const request = JSON.parse(writer ?? '{}') as { tools: { function: { name: string } }[] };
      const names = request.tools.map((tool) => tool.function.name);
      expect(names).toEqual(expect.arrayContaining(['discover', 'exec']));
      expect(names).not.toContain('write');
      expect(writer).not.toContain('Saved as session:exec-');
      // The bucket keeps it in the parent's folder only.
      const bucket = ((await target.getWorker().getEnv()) as { PO_ARTIFACTS: R2Bucket }).PO_ARTIFACTS;
      const notes = async () =>
        (await bucket.list()).objects.map((object) => object.key).filter((key) => key.endsWith('/child-notes.md'));
      await expect.poll(notes, { timeout: 30_000 }).toHaveLength(1);
      expect((await notes())[0]).toMatch(/\/sessions\/writer-parent\/child-notes\.md$/u);
    } finally {
      await target.close();
    }
  });

  it('refuses a forwarded session starter that names nobody or another org, as the hosted gateway sends it', async () => {
    const target = harness({ ...providerVars, PO_IDENTITY_ISSUER: 'https://po.test' }, 'wrangler.artifacts.jsonc');
    try {
      await target.listen();
      const env = (await target.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace };
      const id = 'hosted-starter';
      const session = env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName(`ws/${id}`));
      const open = (starter: string) =>
        session.fetch(`https://po.test/api/workspaces/ws/sessions/${id}/plugins/artifacts/`, {
          headers: { 'x-po-session-id': id, 'x-po-cloud-org': 'org_1', 'x-po-session-starter': starter },
        });
      const starter = (org: string) => JSON.stringify({ issuer: 'https://po.test', subject: 'ada', org });
      // Never read as unattributed, which would hand the session its org's shelf as Personal.
      expect((await open('{not json')).status).toBe(403);
      expect((await open(JSON.stringify({ issuer: 'https://po.test', org: 'org_1' }))).status).toBe(403);
      expect((await open(starter('org_2'))).status).toBe(403);
      expect((await open(starter('org_1').replace('po.test', 'other.test'))).status).toBe(403);
      const admitted = await open(starter('org_1'));
      expect(admitted.status, await admitted.clone().text()).toBe(200);
    } finally {
      await target.close();
    }
  });
  it('keeps session artifacts in the bucket and serves them to the Artifacts panel', async () => {
    const target = harness(providerVars, 'wrangler.artifacts.jsonc');
    try {
      await target.listen();
      const id = 'artifact-session';
      const { client } = await connectSocket(id, target);
      const session = await client.get(PoSessionContract, { sessionId: id });
      await session.prompt({ text: 'edge-artifact-proof', waitFor: 'settled' });
      const worker = target.getWorker();
      const bucket = ((await worker.getEnv()) as { PO_ARTIFACTS: R2Bucket }).PO_ARTIFACTS;
      const ownerId = ((await worker.getEnv()) as { PO_OWNER: DurableObjectNamespace }).PO_OWNER.idFromName(
        'owner',
      ).toString();
      const stored = await bucket.get(`${ownerId}/sessions/artifact-session/reports/notes.md`);
      expect(await stored?.text()).toBe('kept in the bucket');
      const owner = await worker.getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
      await owner.exec(
        'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
        id,
        'ws',
        id,
        new Date().toISOString(),
      );
      const base = `https://po.test/api/workspaces/ws/sessions/${id}/plugins/artifacts`;
      const headers = { authorization: `Bearer ${TOKEN}` };
      const list = await target.fetch(`${base}/`, { headers });
      expect(list.status, await list.clone().text()).toBe(200);
      expect(await list.json()).toMatchObject({ items: [{ path: 'reports/notes.md', size: 18 }] });
      const content = await target.fetch(`${base}/content?path=reports%2Fnotes.md`, { headers });
      expect(content.status, await content.clone().text()).toBe(200);
      expect(await content.text()).toBe('kept in the bucket');
      const moved = await target.fetch(`${base}/move`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'reports/notes.md' }),
      });
      expect(moved.status, await moved.clone().text()).toBe(200);
      expect(await (await bucket.get(`${ownerId}/shelf/reports/notes.md`))?.text()).toBe('kept in the bucket');
      expect(await bucket.head(`${ownerId}/sessions/artifact-session/reports/notes.md`)).toBeNull();
      // The host's Space page shows that same shelf as the owner's Personal folder.
      const shelf = await target.fetch('https://po.test/api/plugins/space/?space=personal', { headers });
      expect(shelf.status, await shelf.clone().text()).toBe(200);
      expect(await shelf.json()).toMatchObject({ items: [{ path: 'reports/notes.md', size: 18 }] });
      // The same owner reports what its sessions used, read by the metrics settings panel.
      const usage = await target.fetch('https://po.test/api/plugins/log/usage', { headers });
      expect(usage.status, await usage.clone().text()).toBe(200);
      expect(await usage.json()).toMatchObject({
        rows: [
          { key: 'browser', used: 0, limit: 3600, unit: 'seconds' },
          { key: 'computer', limit: 7200, unit: 'seconds' },
          { key: 'artifacts', used: 18, unit: 'bytes' },
        ],
      });
      // The Browser settings page reads the same meter as a remote browser's status.
      const remote = await target.fetch('https://po.test/api/plugins/browse/remote', { headers });
      expect(remote.status, await remote.clone().text()).toBe(200);
      expect(await remote.json()).toMatchObject({
        usedSeconds: 0,
        limitSeconds: 3600,
        open: 0,
        openLimit: 2,
        idleSeconds: 180,
        resetsAt: expect.stringMatching(/T00:00:00\.000Z$/u),
      });
      const shelved = await target.fetch(
        'https://po.test/api/plugins/space/content?space=personal&path=reports%2Fnotes.md',
        {
          headers,
        },
      );
      expect(await shelved.text()).toBe('kept in the bucket');
      // Deleting the session empties its folder in the bucket and leaves the shelf.
      await bucket.put(`${ownerId}/sessions/artifact-session/left-behind.txt`, 'gone with the session');
      session.release();
      client.dispose();
      const removed = await target.fetch(`https://po.test/api/workspaces/ws/sessions/${id}`, {
        method: 'DELETE',
        headers,
      });
      expect(removed.status, await removed.clone().text()).toBe(204);
      expect((await bucket.list({ prefix: `${ownerId}/sessions/artifact-session/` })).objects).toEqual([]);
      expect(await bucket.head(`${ownerId}/shelf/reports/notes.md`)).not.toBeNull();
    } finally {
      await target.close();
    }
  });

  it('mounts workflows and lists the cloud session catalog', async () => {
    const result = await executeToolPrompt('workflow-list-session', 'edge-workflow-list');
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(returned(result)).toBeDefined();
  });

  it('gives a session the calendar namespace over its owner Calendar', async () => {
    const id = 'calendar-namespace-session';
    // The owner's Calendar serves only sessions in its directory, as API-created sessions are.
    const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    await owner.exec(
      'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
      id,
      'ws',
      id,
      new Date().toISOString(),
    );
    expect(returned(await executeToolPrompt(id, 'edge-calendar-proof'))).toEqual({ calendar: 'object', events: 0 });
  });

  it('passes admitted None to an in-process workflow step in its durable child slot', async () => {
    const [id] = NO_PROFILE_SESSIONS;
    await executeToolPrompt(id, 'edge-workflow-seed');
    const first = completionBodies.length;
    const launched = await executeToolPrompt(id, 'edge-workflow-launch');
    expect(JSON.stringify(returned(launched))).not.toContain('Error:');
    await expect
      .poll(
        () => {
          for (const body of completionBodies.slice(first)) {
            const { messages, tools } = JSON.parse(body) as {
              messages: { role: string; content: unknown }[];
              tools?: { function: { name: string } }[];
            };
            if (
              messages.some(
                ({ role, content }) => role === 'user' && JSON.stringify(content).includes('Say scripted hello'),
              )
            )
              return tools?.map((tool) => tool.function.name);
          }
          return [];
        },
        { timeout: 30_000 },
      )
      .toEqual(expect.arrayContaining(['discover', 'exec']));
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
    await expect
      .poll(
        () =>
          storage.exec(
            "SELECT json_type(record, '$.data.selection.requestedProfile') AS requested, json_type(record, '$.data.selection.profile') AS applied FROM pc1_entries WHERE json_extract(record, '$.kind') = 'po-context' ORDER BY id DESC LIMIT 1",
          ),
        { timeout: 30_000 },
      )
      .toEqual([{ requested: 'null', applied: null }]);
  });

  it('inherits explicit None from the immediate workflow parent, not the primary', async () => {
    const id = 'profileless-workflow-branch-session';
    SCRIPTS['edge-profileless-branch'] = 'await edgeProbe.spawnProfilelessBranch(); return true;';
    expect(returned(await executeToolPrompt(id, 'edge-profileless-branch'))).toBe(true);
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
    expect(
      await storage.exec(
        "SELECT json_type(record, '$.data.selection.requestedProfile') AS requested FROM pc2_entries WHERE json_extract(record, '$.kind') = 'po-context' ORDER BY id DESC LIMIT 1",
      ),
    ).toEqual([{ requested: 'null' }]);
  });
  it('runs a stored workflow and deletes only its definition after approval, retaining run history', async () => {
    const id = 'workflow-library-session';
    await executeToolPrompt(id, 'edge-library-write');
    const result = returned(await executeToolPrompt(id, 'edge-stored-workflow')) as {
      listed: unknown;
      valid: boolean;
      launch: unknown;
    };
    expect(JSON.stringify(result.listed)).toContain(STORED_WORKFLOW_NAME);
    expect(result.valid).toBe(true);
    expect(JSON.stringify(result.launch)).not.toContain('Error:');
    const worker = server.getWorker();
    const owner = await worker.getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    const definitions = () => owner.exec('SELECT name FROM workflow_definitions WHERE level = ?', 'host');
    expect(await definitions()).toContainEqual({ name: STORED_WORKFLOW_NAME });
    const storage = await worker.getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
    const runs = () =>
      storage.exec(
        `SELECT lifecycle, json_extract(state, '$.record.outcome') AS outcome, state FROM ${workflowPrefix}_runs WHERE json_extract(state, '$.record.workflowPath') = ?`,
        STORED_WORKFLOW_PATH,
      );
    await expect.poll(runs, { timeout: 30_000 }).toMatchObject([{ lifecycle: 'completed', outcome: 'success' }]);
    const savedRuns = await runs();
    await executeToolPrompt(id, 'edge-library-neighbor-write');
    const pending = returned(await executeToolPrompt(id, 'edge-stored-delete')) as { name: string; approvalId: string };
    expect(pending).toEqual({ name: 'ApprovalPendingError', approvalId: expect.any(String) });
    const savedDefinitions = await definitions();
    expect(savedDefinitions).toEqual(
      expect.arrayContaining([{ name: STORED_WORKFLOW_NAME }, { name: STORED_WORKFLOW_NEIGHBOR }]),
    );
    const hub = await (await connect(id)).get(PoHubContract, {});
    try {
      expect(
        await hub.invoke({
          mount: { scope: 'host' },
          service: 'approval',
          method: 'decide',
          input: { sessionId: id, id: pending.approvalId, revision: 1, decision: 'approve' },
        }),
      ).toEqual({ ok: true });
      await expect
        .poll(() => storage.exec(`SELECT state FROM ${approval}_requests WHERE id = ?`, pending.approvalId))
        .toEqual([{ state: 'succeeded' }]);
      expect(await definitions()).toEqual(savedDefinitions.filter(({ name }) => name !== STORED_WORKFLOW_NAME));
      expect(JSON.stringify(returned(await executeToolPrompt(id, 'edge-workflow-list')))).not.toContain(
        STORED_WORKFLOW_NAME,
      );
      expect(await runs()).toEqual(savedRuns);
    } finally {
      hub.release();
    }
  }, 60_000);
  it('shares portable FIFO work across compatible hosts with different workspace IDs through PO_OWNER', async () => {
    type Context = import('@agimon-ai/po-calendar/apiContracts').CalendarVerifiedWorkerContext;
    type Request = import('@agimon-ai/po-calendar/edge').CalendarCloudRequest;
    type WorkerRequest = import('@agimon-ai/po-calendar/apiContracts').CalendarWorkerRequest;
    type WorkerResult =
      | import('@agimon-ai/po-calendar/apiContracts').CalendarWorkerReceiveReply
      | import('@agimon-ai/po-calendar/apiContracts').CalendarWorkerDecision;
    const env = (await server.getWorker().getEnv()) as { PO_OWNER: DurableObjectNamespace };
    const owner = () =>
      env.PO_OWNER.get(env.PO_OWNER.idFromName('org:portable-test')) as unknown as {
        calendarMachineCall(context: Context, request: Request): Promise<unknown>;
        calendarWorkerCall(
          caller: import('../src/composition/cloudCalendar').CalendarCaller,
          context: Context,
          request: WorkerRequest,
        ): Promise<WorkerResult>;
        calendarWorkerLanes(
          caller: import('../src/composition/cloudCalendar').CalendarCaller,
          setupDigest: string,
        ): Promise<unknown[]>;
        testCalendarTick(): Promise<void>;
        testCalendarRestart(): Promise<void>;
      };
    const principal = { issuer: 'https://po.test', subject: 'ada' };
    const first = {
      hostId: 'first',
      sessionId: 'first',
      workspaceId: 'first-workspace',
      principal,
      securityScope: 'portable-private',
      setupDigest: 'same-setup',
      enrollmentGeneration: 1,
    };
    const second = { ...first, hostId: 'second', sessionId: 'second', workspaceId: 'second-workspace' };
    const caller = (context: Context) => ({
      org: 'calendar-test',
      workspaceId: context.workspaceId!,
      sessionId: context.sessionId!,
    });
    const worker = (context: Context, request: WorkerRequest) =>
      owner().calendarWorkerCall(caller(context), context, request);
    const create = async (visibility: 'private' | 'shared') => {
      const result = (await owner().calendarMachineCall(first, {
        owner: { level: 'workspace', workspaceId: first.workspaceId },
        method: 'create',
        args: [
          {
            title: visibility,
            prompt: 'Check',
            schedule: { kind: 'interval', seconds: 300 },
            target: { kind: 'newSession', workspaceId: first.workspaceId, cwd: '/workspace' },
            assignment: { profile: 'portable-worker' },
            centralJob: { portable: true, visibility },
          },
        ],
      })) as {
        ok: boolean;
        value: { id: string; centralJob: { lane: { securityScope: string; setupDigest: string } } };
      };
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return result.value;
    };
    const event = await create('private');
    await owner().testCalendarTick();
    const read = (context: Context, id: string) =>
      owner().calendarMachineCall(context, { owner: { level: 'global' }, method: 'get', args: [id] });
    expect(await read(second, event.id)).toMatchObject({ ok: true, value: { id: event.id } });
    const stranger = { ...second, principal: { ...principal, subject: 'bob' } };
    expect(await read(stranger, event.id)).toEqual({ ok: true, value: undefined });
    const receive = (context: Context, requestId: string) =>
      worker(context, { operation: 'receive', input: { requestId, lane: event.centralJob.lane } });
    const results = await Promise.all([receive(first, 'first-pickup'), receive(second, 'second-pickup')]);
    expect(results.filter((result) => result.status === 'reserved')).toHaveLength(1);
    const index = results.findIndex((result) => result.status === 'reserved');
    const reserved = results[index]!;
    if (reserved.status !== 'reserved') throw new Error('Expected reservation');
    const winner = [first, second][index]!;
    expect(
      await worker(winner, {
        operation: 'start',
        input: { ...reserved.reservation, requestId: 'start' },
      }),
    ).toMatchObject({ status: 'started' });
    expect(
      await owner().calendarMachineCall(
        { ...first, setupDigest: 'next-setup' },
        {
          owner: { level: 'workspace', workspaceId: first.workspaceId },
          method: 'update',
          args: [event.id, { assignment: { profile: 'next-profile' } }],
        },
      ),
    ).toMatchObject({ ok: true });
    expect(await owner().calendarWorkerLanes(caller(winner), winner.setupDigest)).toEqual([]);
    // Active RPC references prevent idle eviction. Abort the object to exercise a real cold restart.
    await expect(owner().testCalendarRestart()).rejects.toThrow();
    expect(
      await worker(
        { ...winner, enrollmentGeneration: 2 },
        {
          operation: 'reconcile',
          input: { ...reserved.reservation, requestId: 'stale-identity' },
        },
      ),
    ).toMatchObject({ status: 'rejected' });
    expect(
      await worker(winner, {
        operation: 'settle',
        input: { ...reserved.reservation, requestId: 'settle', result: { state: 'succeeded', summary: 'done' } },
      }),
    ).toMatchObject({ status: 'settled' });
    const shared = await create('shared');
    expect(await read(stranger, shared.id)).toMatchObject({ ok: true, value: { id: shared.id } });
  });

  it('persists Calendar assignment across eviction and never retries a recorded execution', async () => {
    const sessions = ((await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace }).PO_SESSIONS;
    const caller = { workspaceId: 'ws', sessionId: 'calendar-selection-receipt' };
    const name = `ws/${caller.sessionId}`;
    type CalendarRpc = import('../src/composition/cloudCalendar').CalendarSessionRpc;
    const target = () => sessions.get(sessions.idFromName(name)) as unknown as CalendarRpc;
    const selection = { profile: 'missing-calendar-profile', domains: ['coding'], preset: 'default', modes: ['plan'] };
    await target().calendarConfigure(caller, selection);
    const restart = sessions.get(sessions.idFromName(name)) as unknown as { testRestart(): Promise<void> };
    await expect(restart.testRestart()).rejects.toThrow();
    // Reapplying the same assignment after restart must not boot or replace it.
    await target().calendarConfigure(caller, selection);
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name });
    // A started receipt is intentionally incomplete, as after a crash.
    await storage.exec('CREATE TABLE calendar_execution_receipts (id TEXT PRIMARY KEY, result TEXT)');
    await storage.exec("INSERT INTO calendar_execution_receipts (id) VALUES ('already-started')");
    const occurrence = { id: 'already-started' } as Parameters<CalendarRpc['calendarRun']>[2];
    const event = { id: 'event' } as Parameters<CalendarRpc['calendarRun']>[1];
    expect(await target().calendarRun(caller, event, occurrence)).toMatchObject({
      state: 'interrupted',
      error: expect.stringContaining('outcome is unknown'),
    });
    const result = { state: 'succeeded' as const, summary: 'previous result' };
    await storage.exec('UPDATE calendar_execution_receipts SET result=?', JSON.stringify(result));
    expect(await target().calendarRun(caller, event, occurrence)).toEqual(result);
    expect(await target().calendarRun(caller, event, { ...occurrence, id: 'missing-setup' })).toMatchObject({
      state: 'failed',
      error: 'The requested Calendar assignment is not ready.',
    });
  });

  it('holds the session fence through restart on missing storage', async () => {
    const { PO_SESSIONS: ns } = (await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace };
    const get = () =>
      ns.get(ns.idFromName('ws/no-bucket')) as unknown as {
        purgeOwnerSession(ws: string, id: string): Promise<void>;
        testRestart(): Promise<void>;
        fetch(url: string): Promise<Response>;
      };
    await expect(get().purgeOwnerSession('ws', 'no-bucket')).rejects.toThrow();
    await expect(get().testRestart()).rejects.toThrow();
    expect((await get().fetch('https://po.test/api/workspaces/ws/sessions/no-bucket/ws')).status).toBe(410);
    await expect(get().purgeOwnerSession('ws', 'no-bucket')).rejects.toThrow();
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: 'ws/no-bucket' });
    expect(await storage.exec('SELECT state,receipt FROM purge_progress')).toEqual([
      { state: 'tombstoned-purging', receipt: null },
    ]);
  });

  it('rejects late RPC and fetch after purge and Durable Object eviction', async ({ onTestFinished }) => {
    const server = harness(providerVars, 'wrangler.artifacts.jsonc');
    onTestFinished(() => server.close());
    await server.listen();
    const sessions = ((await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace }).PO_SESSIONS;
    const caller = { workspaceId: 'ws', sessionId: 'purged-after-eviction' };
    const name = `ws/${caller.sessionId}`;
    type SessionRpc = import('../src/composition/cloudCalendar').CalendarSessionRpc & {
      purgeOwnerSession(workspaceId: string, sessionId: string): Promise<void>;
      testRestart(): Promise<void>;
      fetch(request: Request): Promise<Response>;
    };
    const target = () => sessions.get(sessions.idFromName(name)) as unknown as SessionRpc;

    await target().purgeOwnerSession(caller.workspaceId, caller.sessionId);
    await expect(target().testRestart()).rejects.toThrow();

    const response = await target().fetch(
      new Request(`https://po.test/api/workspaces/${caller.workspaceId}/sessions/${caller.sessionId}/ws`, {
        headers: { 'x-po-session-id': caller.sessionId },
      }),
    );
    expect(response.status).toBe(410);
    expect(await response.text()).toBe('deleted');
    await expect(target().calendarRelease(caller)).rejects.toThrow();
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name });
    expect(
      await storage.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name != '__miniflare_do_name'",
      ),
    ).toEqual([]);
  });

  it('fires a Calendar prompt from the owner into a listed self-hosted session', { timeout: 120_000 }, async () => {
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    const created = await server.fetch('https://po.test/api/workspaces/default/sessions', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Calendar target' }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const calendar = 'https://po.test/api/plugins/calendar';
    const saved = await server.fetch(`${calendar}/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Cloud calendar proof',
        prompt: 'calendar-cloud-proof: say hello',
        // A one-off an hour out, so only run-now fires it during the test.
        schedule: { kind: 'once', at: Date.now() + 3_600_000, tz: 'UTC' },
        target: { kind: 'existingSession', sessionId },
      }),
    });
    expect(saved.status, await saved.clone().text()).toBe(201);
    const { id } = (await saved.json()) as { id: string };
    const ran = await server.fetch(`${calendar}/events/${id}/run-now`, { method: 'POST', headers });
    expect(ran.status, await ran.clone().text()).toBe(200);
    // The owner woke the session object, prompted it and recorded the settled turn.
    await expect
      .poll(
        async () =>
          (
            (await (await server.fetch(`${calendar}/events/${id}/history`, { headers })).json()) as {
              occurrences: { state: string; error?: string }[];
            }
          ).occurrences[0],
        { timeout: 60_000, interval: 500 },
      )
      .toMatchObject({ state: 'succeeded' });
    expect(completionBodies.some((body) => body.includes('calendar-cloud-proof'))).toBe(true);
    // A session outside the owner's list cannot reach the owner's Calendar.
    const refused = await server.fetch(`${calendar}/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Unlisted',
        prompt: 'never',
        schedule: { kind: 'interval', seconds: 3600 },
        target: { kind: 'existingSession', sessionId: 'not-a-listed-session' },
      }),
    });
    expect(refused.status).toBe(400);
  });

  it('revives a recorded same-object launcher after a restart and refuses an unknown launcher', async () => {
    const id = 'workflow-policy-revival-session';
    SCRIPTS['edge-spawn-launcher'] = 'return { launcherId: await edgeProbe.spawnLauncher(null) };';
    const { launcherId } = returned(await executeToolPrompt(id, 'edge-spawn-launcher')) as { launcherId: string };
    expect(launcherId).toEqual(expect.any(String));
    const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
    const readSelection = () =>
      storage.exec(
        "SELECT id, json_type(record, '$.data.selection.requestedProfile') AS requested FROM pc1_entries WHERE json_extract(record, '$.kind') = 'po-context' ORDER BY id DESC LIMIT 1",
      );
    const [before] = await readSelection();
    expect(before).toMatchObject({ requested: 'null' });
    for (const client of clients.splice(0)) client.dispose();
    const sessions = ((await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace }).PO_SESSIONS;
    const target = sessions.get(sessions.idFromName(`ws/${id}`)) as unknown as { testRestart(): Promise<void> };
    await expect(target.testRestart()).rejects.toThrow();
    SCRIPTS['edge-recover-launcher'] = `return await edgeProbe.recoverPolicy(${JSON.stringify(launcherId)});`;
    expect(returned(await executeToolPrompt(id, 'edge-recover-launcher'))).toEqual({
      environment: { CLAIM: launcherId },
    });
    const [after] = await readSelection();
    expect(after).toMatchObject({ requested: 'null' });
    expect(after?.id).not.toBe(before?.id);
    SCRIPTS['edge-recover-unknown'] = 'return await edgeProbe.recoverPolicy("non-local-launcher");';
    expect(JSON.stringify(await executeToolPrompt(id, 'edge-recover-unknown', 'exec', true))).toContain(
      'source session',
    );
  });

  it(
    'interrupts an unfinished workflow step after its session object restarts, and keeps the finished one',
    { timeout: 180_000 },
    async () => {
      const id = 'workflow-restart-session';
      const latestIs = (marker: string) =>
        completionBodies.filter((body) => {
          const latest = (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages.at(-1);
          return latest?.role === 'user' && JSON.stringify(latest.content).includes(marker);
        }).length;
      await executeToolPrompt(id, 'edge-restart-seed');
      const launched = returned(await executeToolPrompt(id, 'edge-restart-launch')) as { message?: string };
      // The launch answers in prose; its run key is on its own line.
      const runKey = /^Run key: (\S+)$/m.exec(launched.message ?? '')?.[1];
      expect(runKey, JSON.stringify(launched)).toEqual(expect.any(String));
      // The first step finished and the second step's model call is open.
      await expect.poll(() => latestIs('edge-restart-slow'), { timeout: 60_000 }).toBe(1);
      expect(latestIs('edge-restart-quick')).toBe(1);
      const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
      const attempts = async () =>
        (await storage.exec('SELECT step_key, result FROM po_workflow_attempts')) as unknown as {
          step_key: string;
          result: string | null;
        }[];
      expect((await attempts()).map((row) => row.result === null)).toEqual([false, true]);
      for (const client of clients.splice(0)) client.dispose();
      // The running step keeps the object active, so workerd refuses a plain eviction; reset it instead.
      const sessions = ((await server.getWorker().getEnv()) as { PO_SESSIONS: DurableObjectNamespace }).PO_SESSIONS;
      const target = sessions.get(sessions.idFromName(`ws/${id}`)) as unknown as { testRestart(): Promise<void> };
      // The reset ends the call that asked for it, so the call must fail. The Node test proxy reports that as its own
      // decoding error rather than the reset's reason; the status below shows whether the object really restarted.
      await expect(target.testRestart()).rejects.toThrow();
      SCRIPTS['edge-restart-status'] =
        `return await workflow.status({ runKey: ${JSON.stringify(runKey)}, workspace: 'default' });`;
      // Reopening the session runs recovery: the unfinished step is interrupted, never prompted again.
      await expect
        .poll(async () => JSON.stringify(returned(await executeToolPrompt(id, 'edge-restart-status'))), {
          timeout: 90_000,
          interval: 3_000,
        })
        .toContain('This step may have executed before the host restarted. Recovery requires confirmation.');
      expect(
        await storage.exec(
          `SELECT json_extract(state, '$.record.stage') AS stage, json_extract(state, '$.record.outcome') AS outcome FROM ${workflowPrefix}_runs WHERE run_key = ?`,
          runKey,
        ),
      ).toEqual([{ stage: 'error', outcome: 'interrupted' }]);
      expect(latestIs('edge-restart-quick')).toBe(1);
      expect(latestIs('edge-restart-slow')).toBe(1);
      delete SCRIPTS['edge-restart-status'];
    },
  );

  it(
    "parks a workflow step on the person's approval, keeps nothing running, and resumes it in its own session",
    { timeout: 240_000 },
    async () => {
      const id = 'workflow-park-session';
      await executeToolPrompt(id, 'edge-park-seed');
      const launched = returned(await executeToolPrompt(id, 'edge-park-launch')) as { message?: string };
      // A run that parks before its launch is acknowledged answers with its output, which names its run directory.
      const runKey =
        /^Run key: (\S+)$/m.exec(launched.message ?? '')?.[1] ??
        /Run Dir:\s+\S+\/(\S+)$/m.exec(launched.message ?? '')?.[1];
      expect(runKey, JSON.stringify(launched)).toEqual(expect.any(String));
      SCRIPTS['edge-park-status'] =
        `return await workflow.status({ runKey: ${JSON.stringify(runKey)}, workspace: 'default' });`;
      const status = async () => JSON.stringify(returned(await executeToolPrompt(id, 'edge-park-status')));
      await expect.poll(status, { timeout: 90_000, interval: 3_000 }).toContain("Waiting for the person's approval");
      // The run stays in the session that launched it, never in one created for the run.
      const ownerSessionId = /"ownerSessionId":"([^"]+)"/.exec(await status())?.[1];
      expect(ownerSessionId).toBe(id);
      const storage = await server.getWorker().getDurableObjectStorage('PoSessionObject', { name: `ws/${id}` });
      // The parked step left no unfinished attempt behind, so its resume runs it rather than answering interrupted.
      expect(await storage.exec('SELECT step_key FROM po_workflow_attempts')).toEqual([]);
      const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
      // The closed step session's request shows on the session the person started.
      await expect
        .poll(() => owner.exec('SELECT approvals FROM owner_session_attention WHERE session = ?', id))
        .toEqual([{ approvals: 1 }]);

      for (const client of clients.splice(0)) client.dispose();
      await restartSession(id);
      const hub = await (await connect(id)).get(PoHubContract, {});
      const snapshot = (await hub.invoke({
        mount: { scope: 'host' },
        service: 'approval',
        method: 'snapshot',
        input: { offset: 0 },
      })) as { cards: { id: string; sessionId: string; revision: number }[] };
      const [card] = snapshot.cards;
      expect(card?.sessionId).not.toBe(id);
      expect(
        await hub.invoke({
          mount: { scope: 'host' },
          service: 'approval',
          method: 'decide',
          input: { sessionId: card!.sessionId, id: card!.id, revision: card!.revision, decision: 'approve' },
        }),
      ).toEqual({ ok: true });
      hub.release();

      // The launcher reopens and resumes the run: the step reopens its own session, the call runs once and its
      // agent finishes. The step reopens under its existing ID, so no new child slot appears.
      await expect.poll(status, { timeout: 90_000, interval: 3_000 }).toContain('"stage":"completed"');
      expect(returned(await executeToolPrompt(id, 'edge-inspect-proof'))).toMatchObject({ scripts: 1, calls: 1 });
      expect(await storage.exec('SELECT session_id FROM po_session_children')).toEqual([
        { session_id: card!.sessionId },
      ]);
      await expect
        .poll(() => owner.exec('SELECT approvals FROM owner_session_attention WHERE session = ?', id))
        .toEqual([]);
      delete SCRIPTS['edge-park-status'];
    },
  );
  it('reads, searches and edits virtual files through the real default tools', async () => {
    const id = 'file-tools-session';
    expect(returned(await executeToolPrompt(id, 'edge-files-seed'))).toBe(true);
    const image = await executeToolPrompt(id, 'edge-image-proof');
    expect(image.content.find((part) => part.type === 'image')).toMatchObject({ type: 'image', mimeType: 'image/png' });
    const read = await executeToolPrompt(id, 'edge-read-proof');
    const text = (returned(read) as PoHeadlessToolResult['content']).find((part) => part.type === 'text');
    expect(text?.type).toBe('text');
    const output = text?.type === 'text' ? text.text : '';
    const hash = output.match(/^@file .+#([^\n]+)$/m)?.[1];
    const anchor = output.match(/^(2#[^|]+)\|two$/m)?.[1];
    expect(hash).toBeDefined();
    expect(anchor).toBeDefined();
    const grep = await executeToolPrompt(id, 'edge-grep-proof');
    expect(JSON.stringify(grep.content)).toContain('two');
    TOOL_CALLS['edge-edit-proof'] = fileCall('edit', {
      path: '/workspace/tool-proof.txt',
      hash,
      edits: [{ from: anchor, to: anchor, content: 'updated' }],
    });
    await executeToolPrompt(id, 'edge-edit-proof');
    expect(returned(await executeToolPrompt(id, 'edge-files-inspect'))).toEqual({ content: 'one\nupdated\n' });
    expect(returned(await executeToolPrompt(id, 'edge-files-history'))).toMatchObject({
      status: 200,
      body: {
        path: '/workspace/tool-proof.txt',
        versions: expect.arrayContaining([
          expect.objectContaining({ tool: 'edit', origin: 'tool', additions: 1, removals: 1 }),
        ]),
        working: { content: 'one\nupdated\n', unavailable: false },
      },
    });
    delete TOOL_CALLS['edge-edit-proof'];
  });

  it('runs a subagent as its own session in its own object, and deletes it when its lifetime ends', async () => {
    const [, id] = NO_PROFILE_SESSIONS;
    expect(returned(await executeToolPrompt(id, 'edge-files-seed'))).toBe(true);
    const before = new Set(await server.getWorker().listDurableObjectIds('PoSessionObject'));
    // The prompt settles only after the run reported back, so the run is watched while the prompt is still open.
    const prompting = executeToolPrompt(id, 'edge-subagent-proof');
    // The Agents tab reads the session's runs from this channel.
    const viewer = await connect(id);
    const channels = await viewer.get(PoChannelsContract, { sessionId: id });
    await expect
      .poll(() => JSON.stringify(channels.latest.value.subagent_runs ?? null), { timeout: 15_000 })
      .toContain('edge-reader');
    const runs = (channels.latest.value.subagent_runs as { runs: { runId: string; agent: string }[] }).runs;
    const threadId = runs.find((run) => run.agent === 'edge-reader')!.runId;
    channels.release();
    // A run's card opens its conversation as a thread of the parent session. Opened while the run works, it follows
    // the child's live state.
    const thread = await viewer.get(PoThreadContract, { sessionId: id, threadId });
    await expect.poll(() => thread.frame.value?.type, { timeout: 15_000 }).toBe('transcript_state');
    const liveText = () => JSON.stringify(thread.frame.value ?? null);
    await expect.poll(liveText, { timeout: 30_000 }).toContain(SUBAGENT_REPLY);
    const started = await prompting;
    expect(JSON.stringify(started.content)).not.toContain('Forked');
    // The child's own read tool reached the parent's file over the lent `/workspace`.
    const childRead = () =>
      completionBodies.some(
        (body) =>
          body.includes('"content":"edge-read-proof edge-subagent-task"') &&
          body.includes('"role":"tool"') &&
          body.includes('|two') &&
          !body.includes('Saved as session:exec-'),
      );
    await expect.poll(childRead, { timeout: 60_000 }).toBe(true);
    // The parent existed before the run, so a new object with storage is the run's. deleteAll drops its tables.
    const subagentObjects = async () => {
      const found: string[] = [];
      for (const objectId of await server.getWorker().listDurableObjectIds('PoSessionObject')) {
        if (before.has(objectId)) continue;
        const sql = await server.getWorker().getDurableObjectStorage('PoSessionObject', { id: objectId });
        const rows = (await sql.exec(
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        )) as unknown as { n: number }[];
        if (Number(rows[0]?.n ?? 0) > 0) found.push(objectId);
      }
      return found;
    };
    expect(await subagentObjects()).toHaveLength(1);
    // The run's own answer reaches the parent's record of it, not just "completed".
    const parentSaw = async () => {
      const client = await connect(id);
      const session = await client.get(PoSessionContract, { sessionId: id });
      const page = await session.readTranscriptPage({});
      session.release();
      return JSON.stringify(page.entries).includes(SUBAGENT_REPLY);
    };
    await expect.poll(parentSaw, { timeout: 30_000 }).toBe(true);
    // Its pages are read from the child's own object.
    const parent = await viewer.get(PoSessionContract, { sessionId: id });
    const conversation = JSON.stringify((await parent.readTranscriptPage({ threadId })).entries);
    expect(conversation).toContain('edge-subagent-task');
    expect(conversation).toContain(SUBAGENT_REPLY);
    expect(conversation).toContain('"requestedProfile":null');
    parent.release();
    thread.release();
    // An idle release rebuilds the session from storage: its finished run is listed again, from the stored record.
    // With every client gone, po-autostop's release runs (held while a client watched), after its 5 s cooldown.
    for (const client of clients.splice(0)) client.dispose();
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    const reopenedClient = await connect(id);
    const reopened = await reopenedClient.get(PoChannelsContract, { sessionId: id });
    const listed = () => JSON.stringify(reopened.latest.value.subagent_runs ?? null);
    await expect.poll(listed, { timeout: 30_000 }).toContain('edge-reader');
    expect(listed()).toContain('"state":"done"');
    expect(listed()).toContain(SUBAGENT_REPLY);
    reopened.release();
    // The run's session was released with its parent; its conversation still opens, on the reopened parent's files.
    const later = await reopenedClient.get(PoSessionContract, { sessionId: id });
    expect(JSON.stringify((await later.readTranscriptPage({ threadId })).entries)).toContain(SUBAGENT_REPLY);
    // A finished run has no live state left to follow: its thread is ready to page.
    const finished = await reopenedClient.get(PoThreadContract, { sessionId: id, threadId });
    await expect.poll(() => finished.frame.value?.type, { timeout: 15_000 }).toBe('transcript_ready');
    finished.release();
    later.release();
    // Its alarm deletes it once its lifetime ends, with no request to wake it.
    await expect
      .poll(async () => (await subagentObjects()).length, { timeout: SUBAGENT_TEST_LIFETIME_MS + 30_000 })
      .toBe(0);
  });

  it('forks a subagent from parent context and carries explicit None into the child', async () => {
    const [, , id] = NO_PROFILE_SESSIONS;
    await executeToolPrompt(id, 'edge-forker-seed');
    await executeToolPrompt(id, 'edge-fork-proof');
    // The child's first model request ends with its task and carries the parent's earlier turn from the JSON history.
    const forked = () =>
      completionBodies.some((body) => {
        const { messages } = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
        const latest = messages.at(-1);
        return (
          latest?.role === 'user' &&
          JSON.stringify(latest.content).includes('edge-fork-task') &&
          messages.slice(0, -1).some((message) => JSON.stringify(message.content).includes('edge-forker-seed'))
        );
      });
    await expect.poll(forked, { timeout: 60_000 }).toBe(true);
    const viewer = await connect(id);
    const channels = await viewer.get(PoChannelsContract, { sessionId: id });
    const session = await viewer.get(PoSessionContract, { sessionId: id });
    try {
      const runs = () =>
        (channels.latest.value.subagent_runs as { runs: { runId: string; agent: string }[] } | undefined)?.runs;
      await expect.poll(() => runs()?.find((run) => run.agent === 'edge-forker')).toBeDefined();
      const threadId = runs()?.find((run) => run.agent === 'edge-forker')?.runId;
      if (!threadId) throw new Error('Missing forked subagent thread.');
      const { entries } = await session.readTranscriptPage({ threadId });
      const context = (entries as { customType?: string; data?: { selection?: object } }[])
        .filter((entry) => entry.customType === 'po-context')
        .at(-1);
      expect(context?.data?.selection).toMatchObject({ requestedProfile: null });
      expect(context?.data?.selection).not.toHaveProperty('profile');
    } finally {
      channels.release();
      session.release();
    }
  });
  it('serves actual HTTP file bytes, ranges and pinned versions from the admitted session', async () => {
    const id = 'http-file-session';
    expect(returned(await executeToolPrompt(id, 'edge-files-seed'))).toBe(true);
    const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    await owner.exec(
      'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
      id,
      'ws',
      id,
      new Date().toISOString(),
    );
    const route = `https://po.test/api/workspaces/ws/sessions/${id}/file?path=%2Fworkspace%2Ftool-proof.txt`;
    const headers = { authorization: `Bearer ${TOKEN}` };
    const read = await server.fetch(route, { headers });
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.text()).toBe('one\ntwo\n');
    expect(read.headers.get('etag')).toBeTruthy();
    const range = await server.fetch(route, { headers: { ...headers, range: 'bytes=0-2' } });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe('one');
    expect((await server.fetch(route, { headers: { ...headers, 'if-match': 'stale-version' } })).status).toBe(412);
    expect((await server.fetch(route.replace(id, 'not-listed'), { headers })).status).toBe(404);
  });

  it('publishes saved org settings to a live session and serves durable recorded metrics', async () => {
    const id = 'hosted-settings-session';
    await executeToolPrompt(id, 'edge-hosted-settings');
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    const config = 'https://po.test/api/settings/';
    const before = await server.fetch(`${config}?key=modes.planning.main.thinking`, { headers });
    expect(before.status, await before.clone().text()).toBe(200);
    const input = (await before.json()) as { hashes: { host: string } };
    const save = await server.fetch(`${config}value`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        repoRoot: '',
        scope: 'host',
        expectedHash: input.hashes.host,
        keyPath: ['modes', 'planning', 'main', 'thinking'],
        value: 'high',
      }),
    });
    expect(save.status, await save.clone().text()).toBe(200);
    const ownerFiles = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    const savedConfig = await ownerFiles.exec(
      'SELECT CAST(content AS TEXT) AS text FROM po_fs_entries WHERE path = ?',
      '/home/po/.po/config.yaml',
    );
    expect(savedConfig).toEqual([{ text: expect.stringContaining('high') }]);
    expect(returned(await executeToolPrompt(id, 'edge-hosted-settings'))).toMatchObject({
      thinking: 'high',
      savedThinking: 'high',
      workspacePath: '/workspace/.po/config.yaml',
      mcpApproval: false,
    });
    const current = (await save.json()) as { hashes: { host: string } };
    const disabled = await server.fetch(`${config}value`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        repoRoot: '',
        scope: 'host',
        expectedHash: current.hashes.host,
        keyPath: ['modes', 'autocompact', 'enabled'],
        value: 'false',
      }),
    });
    expect(disabled.status, await disabled.clone().text()).toBe(200);
    expect(returned(await executeToolPrompt(id, 'edge-hosted-settings'))).toMatchObject({ autocompactEnabled: false });
    expect(returned(await executeToolPrompt('new-hosted-settings-session', 'edge-hosted-settings'))).toMatchObject({
      thinking: 'high',
      autocompactEnabled: false,
    });
    const approval = await server.fetch('https://po.test/api/plugins/mcp/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ autoApproveDestructiveTools: true }),
    });
    expect(approval.status, await approval.clone().text()).toBe(200);
    expect(returned(await executeToolPrompt(id, 'edge-hosted-settings'))).toMatchObject({
      thinking: 'high',
      mcpApproval: true,
    });
    const revoke = await server.fetch('https://po.test/api/plugins/mcp/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ autoApproveDestructiveTools: false }),
    });
    expect(revoke.status, await revoke.clone().text()).toBe(200);
    expect(returned(await executeToolPrompt(id, 'edge-hosted-settings'))).toMatchObject({ mcpApproval: false });
    const metrics = await server.fetch('https://po.test/api/plugins/log/metrics?period=all&dimension=session', {
      headers,
    });
    expect(metrics.status, await metrics.clone().text()).toBe(200);
    const body = (await metrics.json()) as { totals: { totalRecords: number } };
    expect(body.totals.totalRecords).toBeGreaterThan(0);
    const store = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    const recorded = await store.exec(`SELECT COUNT(*) AS count FROM ${logPrefix}_usage`);
    expect(recorded[0].count).toBeGreaterThan(0);
    await restartOwner(server);
    const recovered = await server.fetch('https://po.test/api/plugins/log/metrics?period=all&dimension=session', {
      headers,
    });
    expect(recovered.status, await recovered.clone().text()).toBe(200);
    const recoveredBody = (await recovered.json()) as { totals: { totalRecords: number } };
    expect(recoveredBody.totals.totalRecords).toBeGreaterThanOrEqual(body.totals.totalRecords);
  });

  it('serves real Session MCP config, persisted client CRUD and protocol authentication', async () => {
    const id = 'hosted-mcp-session';
    await executeToolPrompt(id, 'edge-hosted-settings');
    const owner = await server.getWorker().getDurableObjectStorage('PoOwnerObject', { name: 'owner' });
    await owner.exec(
      'INSERT OR IGNORE INTO owner_sessions_list (id, workspace, name, created) VALUES (?, ?, ?, ?)',
      id,
      'ws',
      id,
      new Date().toISOString(),
    );
    const route = `https://po.test/api/workspaces/ws/sessions/${id}/mcp`;
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'x-po-mcp-csrf': '1' };
    const config = await server.fetch(`${route}/config`, { headers });
    expect(config.status, await config.clone().text()).toBe(200);
    expect(await config.json()).toMatchObject({
      audience: route,
      tokenEndpoint: `${route}/oauth/token`,
      authorizationEndpoint: `${route}/oauth/authorize`,
    });
    const create = await server.fetch(`${route}/clients`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'session', authMethod: 'api_key', name: 'Hosted test' }),
    });
    expect(create.status, await create.clone().text()).toBe(201);
    const { client } = (await create.json()) as { client: { clientId: string; clientSecret: string } };
    const list = await server.fetch(`${route}/clients`, { headers });
    expect(list.status).toBe(200);
    const listed = await list.text();
    expect(listed).toContain(client.clientId);
    expect(listed).not.toContain(client.clientSecret);
    const publicRefused = await server.fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hosted-test', version: '1' } },
      }),
    });
    expect(publicRefused.status).toBe(401);
    const discover = await server.fetch(route, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${client.clientSecret}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'server/discover',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'hosted-test', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(discover.status, await discover.clone().text()).toBe(200);
    expect(await discover.text()).toContain('instructions');
    const remove = await server.fetch(`${route}/clients/${client.clientId}`, { method: 'DELETE', headers });
    expect(remove.status, await remove.clone().text()).toBe(200);
  });

  it('refuses supervised Bash explicitly on the Worker', async () => {
    const result = await executeToolPrompt('bash-refusal-session', 'edge-bash-proof', 'bash', true);
    expect(JSON.stringify(result.content)).toContain('403: untrusted-project commands require an isolated runner.');
  });

  it('saves and lists prompts through the mounted library API', async () => {
    expect(returned(await executeToolPrompt('prompts-session', 'edge-prompts-save'))).toMatchObject({
      status: 200,
      body: { prompt: { name: 'edge-proof', text: 'Durable Worker prompt' }, replaced: false },
    });
    expect(returned(await executeToolPrompt('prompts-session', 'edge-prompts-list'))).toMatchObject({
      status: 200,
      body: { prompts: [{ name: 'edge-proof', text: 'Durable Worker prompt' }] },
    });
  });

  it('boots the session but refuses retained log queries without a session binding', async () => {
    expect(returned(await executeToolPrompt('logs-session', 'edge-logs-proof'))).toEqual({
      error: 'Retained log queries require a session binding.',
    });
  });
  it('T-turn: a prompt yields the scripted assistant text', async () => {
    const client = await connect(sessionId);
    const session = await client.get(PoSessionContract, { sessionId });
    await session.prompt({ text: 'say hello', waitFor: 'settled' });
    const page = await session.readTranscriptPage({});
    expect(JSON.stringify(page.entries)).toContain(REPLY);
    expect(completions).toBeGreaterThan(0);
    session.release();
  });

  it(
    'T-idle: an attached client keeps a settled session; once it leaves, reattach keeps the transcript',
    {
      timeout: 40_000,
    },
    async () => {
      const { client, socket } = await connectSocket(sessionId);
      let closed: { code: number; reason: string } | undefined;
      socket.addEventListener('close', ({ code, reason }) => (closed = { code, reason }));
      const session = await client.get(PoSessionContract, { sessionId });
      await session.prompt({ text: 'say hello again', waitFor: 'settled' });
      // po-autostop's 5 s cooldown passes. Releasing now would only make the page reconnect and cold-boot the
      // session, hiding its composer, so the attached socket stays open.
      await new Promise((resolve) => setTimeout(resolve, 8000));
      expect(closed).toBeUndefined();
      expect((await session.getState()).sessionId).toBe(sessionId);
      session.release();
      // With every client gone, the held release runs; the next attach still reads the stored transcript.
      for (const open of clients.splice(0)) open.dispose();
      await expect.poll(() => closed).toBeDefined();
      const { client: reattached, socket: reopened } = await connectSocket(sessionId);
      let disconnected = false;
      reopened.addEventListener('close', () => {
        disconnected = true;
      });
      const again = await reattached.get(PoSessionContract, { sessionId });
      expect((await again.getState()).sessionId).toBe(sessionId);
      const transcript = JSON.stringify((await again.readTranscriptPage({})).entries);
      expect(transcript).toContain('say hello again');
      expect(transcript).toContain(REPLY);
      again.release();
      for (const open of clients.splice(0)) open.dispose();
      await expect.poll(() => disconnected).toBe(true);
    },
  );

  it(
    'T-durable: transcript, file history and prompts survive a Durable Object restart',
    { timeout: 120_000 },
    async () => {
      for (const client of clients.splice(0)) client.dispose();
      for (const id of [sessionId, 'file-tools-session', 'prompts-session', 'modes-session', 'goal-history-session']) {
        await restartSession(id);
      }
      const client = await connect(sessionId);
      const session = await client.get(PoSessionContract, { sessionId });
      expect((await session.getState()).sessionId).toBe(sessionId);
      // The newest page can be all session-setting entries written on reopen, so walk back to the conversation.
      const entries: unknown[] = [];
      for (let cursor: string | null | undefined, pages = 0; pages < 20; pages++) {
        const page = await session.readTranscriptPage(cursor ? { cursor, direction: 'older' } : {});
        entries.unshift(...page.entries);
        cursor = page.olderCursor;
        if (!cursor) break;
      }
      const transcript = JSON.stringify(entries);
      expect(transcript).toContain('say hello');
      expect(transcript).toContain(REPLY);
      session.release();
      expect(returned(await executeToolPrompt('file-tools-session', 'edge-files-history'))).toMatchObject({
        status: 200,
        body: {
          versions: expect.arrayContaining([
            expect.objectContaining({ tool: 'edit', origin: 'tool', additions: 1, removals: 1 }),
          ]),
          working: { content: 'one\nupdated\n', unavailable: false },
        },
      });
      expect(returned(await executeToolPrompt('prompts-session', 'edge-prompts-list'))).toMatchObject({
        status: 200,
        body: { prompts: [{ name: 'edge-proof', text: 'Durable Worker prompt' }] },
      });
      const restored = await connect('modes-session');
      const restoredSession = await restored.get(PoSessionContract, { sessionId: 'modes-session' });
      await restoredSession.prompt({ text: 'restore modes', waitFor: 'settled' });
      const modesBase = 'https://po.test/api/workspaces/ws/sessions/modes-session/plugins';
      const modesHeaders = { authorization: `Bearer ${TOKEN}` };
      const modes = (await (await server.fetch(`${modesBase}/modes/current`, { headers: modesHeaders })).json()) as {
        modes: { id: string; activation: string }[];
      };
      expect(modes.modes).toContainEqual(expect.objectContaining({ id: 'plan', activation: 'active' }));
      expect(await (await server.fetch(`${modesBase}/plans/current`, { headers: modesHeaders })).json()).toMatchObject({
        content: '# Saved edge plan',
      });
      expect(
        await (await server.fetch(`${modesBase}/author/file?path=tool-proof.txt`, { headers: modesHeaders })).text(),
      ).toBe('saved by Author');
      const modesStorage = await server
        .getWorker()
        .getDurableObjectStorage('PoSessionObject', { name: 'ws/goal-history-session' });
      expect(
        JSON.stringify(
          await modesStorage.exec(
            "SELECT CAST(content AS TEXT) AS text FROM po_fs_entries WHERE path LIKE '/workspace/.po/goal-history/%.json'",
          ),
        ),
      ).toContain('Keep edge history durable');
      restoredSession.release();
      expect(returned(await executeToolPrompt('prompts-session', 'edge-prompts-delete'))).toMatchObject({
        status: 200,
      });
      expect(returned(await executeToolPrompt('prompts-session', 'edge-prompts-list'))).toEqual({
        status: 200,
        body: { prompts: [] },
      });
    },
  );
});

// Cloud never loads the remote access gateway; po-federation is the only federation piece it composes.
it('bundles no remote access gateway', () => {
  const bundle = readFileSync(join(TEST_ROOT, 'worker.js'), 'utf8');
  for (const gatewayMessage of [
    'Remote HTTP requests must use the sealed gateway.',
    'Session MCP management is only available on the host.',
    'The tunnel listener has no TCP address.',
  ])
    expect(bundle).not.toContain(gatewayMessage);
});
