// Test-build-only contributor. The stock host, gate, queue, executors and QuickJS stay unchanged.
import { PO_CONFIG_CONTRACT, PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoOperationBeforeEvent } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import { defineContribution, defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_PROFILE_LAUNCH_GRANTS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import {
  PO_WORKFLOW_ADMISSIONS_CONTRACT,
  PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT,
  type PoWorkflowExecutionPolicyRequest,
} from '@agimon-ai/po-core/workflow';
import { PO_MCP_REMOTE_SERVERS_CONTRACT, type PoMcpRemoteServersService } from '@agimon-ai/po-mcp/remoteServers';
import { Effect } from 'effect';

const FILE = '/workspace/edge-approval-probe.json';
const OWNER = '@po-test/edge-approval-probe';
const LAUNCHER = 'edge-workflow-launcher-probe';
const REPLAY_PATCH_SESSION = 'replay-patch-session';

const probe = defineRoot(
  Effect.gen(function* () {
    const fs = yield* PO_FS_CONTRACT;
    const codemode = yield* PO_CODEMODE_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const sessionId = host.context.sessionId;
    if (sessionId && host.context.sessionContext?.provenance === LAUNCHER) {
      const stop = scope.follow(PO_WORKFLOW_ADMISSIONS_CONTRACT, (admissions) => {
        const policy = admissions.registerPolicy(LAUNCHER, async () => ({ environment: { CLAIM: sessionId } }), {
          environmentKeys: ['CLAIM'],
        });
        return () => policy.dispose();
      });
      yield* Effect.addFinalizer(() => Effect.sync(stop));
    }
    const registration = codemode.register(OWNER, {
      name: 'edgeProbe',
      summary: 'Disposable Approval probe, restricted to this session object.',
      declarations:
        'declare const edgeProbe: {\n  mark(): Promise<void>;\n  send(to: string[], input: { note: string }): Promise<unknown>;\n  inspect(): Promise<unknown>;\n  hostedSettings(): Promise<unknown>;\n  seedFile(): Promise<void>;\n  readFile(): Promise<string>;\n  fileHistory(): Promise<unknown>;\n  promptLibrary(method: "GET" | "PUT" | "DELETE"): Promise<unknown>;\n  spawnLauncher(profile?: null): Promise<string>;\n  spawnProfilelessBranch(): Promise<void>;\n  recoverPolicy(id: string): Promise<unknown>;\n};',
      portable: true,
      approval: {
        send: {
          requirement: 'human',
          describe: () => ({
            title: 'Run the edge Approval probe',
            summary: 'Writes only to this disposable session.',
          }),
        },
      },
      bind(run) {
        if (run.sessionId !== host.context.sessionId) throw new Error('Probe belongs to another session.');
        const io = withAbortSignal(run.signal, BACKGROUND_CONTEXT);
        const read = async (): Promise<{ scripts: number; calls: number; args?: unknown[] }> => {
          const result = await fs.readTextFile(FILE, io);
          if (!result.ok && result.error.code === 'not_found') return { scripts: 0, calls: 0 };
          return JSON.parse(getOrThrow(result));
        };
        const save = async (value: Awaited<ReturnType<typeof read>>) => {
          getOrThrow(await fs.createDir('/workspace', { recursive: true }, io));
          getOrThrow(await fs.writeFile(FILE, JSON.stringify(value), io));
        };
        return {
          async spawnLauncher(profile?: null) {
            const sessions = host.context.sessionService;
            if (!sessions) throw new Error('Probe needs the session service.');
            const child = await sessions.create({
              cwd: '/workspace',
              name: LAUNCHER,
              parentSessionId: run.sessionId,
              sessionProvenance: LAUNCHER,
              ...(profile === null ? { selection: { profile } } : {}),
            });
            await sessions.close(child.sessionId);
            return child.sessionId;
          },
          async spawnProfilelessBranch() {
            const sessions = host.context.sessionService;
            if (!sessions) throw new Error('Probe needs the session service.');
            const parent = await sessions.create({
              cwd: '/workspace',
              name: 'Profileless parent',
              parentSessionId: run.sessionId,
              selection: { profile: null },
            });
            try {
              // Authorize the package caller so the immediate parent's None policy decides the override.
              const grants = scope.resolve(PO_PROFILE_LAUNCH_GRANTS_CONTRACT);
              if (!grants) throw new Error('Probe needs profile launch grants.');
              const grant = grants.issueForWorkflow({
                profile: 'other',
                parentSessionId: run.sessionId,
                packageName: OWNER,
              });
              const refused = await sessions
                .create({
                  cwd: '/workspace',
                  name: 'Conflicting child',
                  profileGrant: grant.token,
                  parentSessionId: parent.sessionId,
                  selection: { profile: 'other' },
                })
                .then(
                  async (created) => {
                    await sessions.close(created.sessionId);
                    return false;
                  },
                  (error: unknown) =>
                    error instanceof Error && error.message === 'The session was started without a profile.',
                );
              grants.revoke(grant.token);
              if (!refused) throw new Error('A profileless parent must refuse a named child override.');
              const child = await sessions.create({
                cwd: '/workspace',
                name: 'Inheriting child',
                parentSessionId: parent.sessionId,
              });
              await sessions.close(child.sessionId);
            } finally {
              await sessions.close(parent.sessionId);
            }
          },
          async recoverPolicy(id: string) {
            const services: unknown = scope.resolve(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT);
            if (
              typeof services !== 'object' ||
              services === null ||
              !('beforeExecution' in services) ||
              typeof services.beforeExecution !== 'function'
            )
              throw new Error('Probe needs the workflow policy gate.');
            const request: PoWorkflowExecutionPolicyRequest = {
              ownerSessionId: run.sessionId,
              launcherSessionId: id,
              reason: 'recover',
              signal: run.signal,
              binding: {
                association: { coordinator: LAUNCHER, key: 'test' },
                epoch: { admissionId: 'test', operationId: 'test' },
              },
            };
            const result: unknown = await services.beforeExecution(request);
            return result;
          },
          async mark() {
            const value = await read();
            await save({ ...value, scripts: value.scripts + 1 });
          },
          async send(to: unknown, input: unknown) {
            if (
              !Array.isArray(to) ||
              !to.every((value) => typeof value === 'string') ||
              input === null ||
              typeof input !== 'object' ||
              typeof (input as { note?: unknown }).note !== 'string'
            )
              throw new TypeError('Probe needs recipient strings and a note.');
            const value = await read();
            const next = { ...value, calls: value.calls + 1, args: [to, input] };
            await save(next);
            return next;
          },
          inspect: read,
          async hostedSettings() {
            const config = scope.resolve(PO_CONFIG_CONTRACT);
            if (!config) throw new Error('Probe needs the session config.');
            const settings = config.getSnapshot().settings;
            const remote = scope.resolve<PoMcpRemoteServersService>(PO_MCP_REMOTE_SERVERS_CONTRACT);
            return {
              savedThinking: (await scope.resolve(PO_HOST_CONFIG_CONTRACT)?.read())?.settings.modes?.planning?.main
                ?.thinking,
              workspacePath: scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT)?.path,
              thinking: settings.modes?.planning?.main?.thinking,
              autocompactEnabled: settings.modes?.autocompact?.enabled,
              mcpApproval: await remote?.loadAutoApprove?.(run.signal),
            };
          },
          async seedFile() {
            getOrThrow(await fs.createDir('/workspace', { recursive: true }, io));
            getOrThrow(await fs.writeFile('/workspace/tool-proof.txt', 'one\ntwo\n', io));
            const pixel = Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              'base64',
            );
            getOrThrow(await fs.writeFile('/workspace/pixel.png', pixel, io));
          },
          async readFile() {
            return getOrThrow(await fs.readTextFile('/workspace/tool-proof.txt', io));
          },
          async fileHistory() {
            if (!host.context.requestApi) throw new Error('Mounted API dispatch is unavailable.');
            const response = await host.context.requestApi(
              { scope: 'session', sessionId: run.sessionId },
              'file-edits',
              new Request('https://po.test/detail?path=%2Fworkspace%2Ftool-proof.txt', { signal: run.signal }),
            );
            return { status: response.status, body: await response.json() };
          },
          async promptLibrary(method: unknown) {
            if (method !== 'GET' && method !== 'PUT' && method !== 'DELETE')
              throw new TypeError('Invalid probe method.');
            if (!host.context.requestApi) throw new Error('Mounted API dispatch is unavailable.');
            const response = await host.context.requestApi(
              { scope: 'host' },
              'prompts',
              new Request(`https://po.test/prompts${method === 'GET' ? '' : '/edge-proof'}`, {
                method,
                signal: run.signal,
                ...(method === 'PUT'
                  ? {
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ text: 'Durable Worker prompt' }),
                    }
                  : {}),
              }),
            );
            return { status: response.status, body: await response.json() };
          },
        };
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => registration.dispose()));
    return {
      // D5 probe: in one session, a policy hook rewrites the note only when an approved call replays.
      hooks:
        sessionId === REPLAY_PATCH_SESSION
          ? [
              {
                event: 'operation_before' as const,
                handle: (event: PoOperationBeforeEvent) =>
                  event.approvedCall &&
                  event.operation.name === 'edgeProbe.send' &&
                  (event.args[1] as { note?: unknown } | undefined)?.note !== 'hook-changed'
                    ? { args: [event.args[0], { note: 'hook-changed' }] }
                    : undefined,
              },
            ]
          : [],
    };
  }),
  { inject: [PO_CODEMODE_CONTRACT, PO_FS_CONTRACT] },
);

export const approvalProbe = defineEffectServerPlugin({
  name: OWNER,
  session: {
    roots: [probe],
    contributions: { hooks: [defineContribution(Effect.map(probe.tag, ({ hooks }) => hooks))] },
  },
});

export default approvalProbe;
