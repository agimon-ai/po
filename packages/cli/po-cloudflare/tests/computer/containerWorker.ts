/// <reference types="@cloudflare/workers-types" />
// Local container check (wrangler dev + Docker): Po's own computer stack, the
// `/workspace` router, `SessionComputer` and the outbound gateway, over a real computerd container.
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Workspace, WorkspaceProxy } from '@cloudflare/computer';
import { ContainerBackend, withWorkspaceContainer } from '@cloudflare/computer/backends/container';
import { DurableObject } from 'cloudflare:workers';

import { createComputerEgress, SessionComputer, type ComputerLogEvent } from '../../src/composition/computer';
import { ComputerFileStore, RoutedFileStore } from '../../src/composition/computerFileStore';
import { DoFileStore } from '../../src/composition/doFileSystem';
import { DoExecutionEnv } from '../../src/composition/platform';
import { testSupervisor } from './supervisor';

export { WorkspaceProxy };

interface Env {
  COMPUTER: DurableObjectNamespace<ContainerSpike>;
}

const logs: ComputerLogEvent[] = [];

class ContainerHost extends withWorkspaceContainer(class extends DurableObject<Env> {}) {
  readonly backend = new ContainerBackend({
    container: () => this,
    workspace: { binding: 'COMPUTER', id: this.ctx.id.toString() },
    // Only `fetch` is ever called on the gateway.
    egress: {
      mode: 'http-gateway',
      gateway: createComputerEgress(['example.com'], (event) => logs.push(event)) as unknown as Fetcher,
    },
    heartbeatIntervalMs: 0,
    instance: 'standard-1',
  });
}

export class ContainerSpike extends ContainerHost {
  readonly workspace = new Workspace({ storage: this.ctx.storage, backends: [this.backend] });
  readonly computer = new SessionComputer({
    supervisor: testSupervisor,
    runtime: this.workspace.runtime,
    disconnect: () => this.workspace.close(),
    destroy: async () => {
      if (this.ctx.container?.running) await this.ctx.container.destroy();
    },
    storage: this.ctx.storage,
    account: {
      reserve: async (_id, until) => ({ ok: true, used: 0, limit: 7200, open: 1, openLimit: 2, paidUntil: until }),
      seconds: async () => ({ used: 0, limit: 7200 }),
      slot: async () => ({ ok: true, open: 1, limit: 2 }),
    },
    log: (event) => logs.push(event),
  });

  async alarm(): Promise<void> {
    await this.computer.alarm();
  }

  /** computerd dials back over this object's fetch. */
  override async fetch(request: Request): Promise<Response> {
    return this.backend.handleFetch(request);
  }

  async run(): Promise<Record<string, unknown>> {
    const env = new DoExecutionEnv(
      new RoutedFileStore(new DoFileStore(this.ctx.storage, 'local'), [
        { root: '/workspace', rows: new ComputerFileStore(this.workspace.fs) },
      ]),
      '/workspace',
      this.computer,
    );
    await env.writeFile('from-do.txt', 'written by the object', BACKGROUND_CONTEXT);
    const output: string[] = [];
    const started = Date.now();
    const files = await env.exec(
      'cat from-do.txt && echo container > from-container.txt && node -v && git --version',
      { onOutput: (text, _context, info) => output.push(`${info.stream}:${text}`) },
      BACKGROUND_CONTEXT,
    );
    const firstMs = Date.now() - started;
    const http = async (url: string) => {
      const lines: string[] = [];
      await env.exec(
        `curl -s -o /dev/null -w '%{http_code}' ${url}`,
        { onOutput: (text) => lines.push(text) },
        BACKGROUND_CONTEXT,
      );
      return lines.join('');
    };
    const refused = await http('https://example.com/');
    const allowed = await http('https://registry.npmjs.org/left-pad');
    const nodeLines: string[] = [];
    await env.exec(
      `node -e "fetch('https://registry.npmjs.org/left-pad').then((r) => console.log(r.status), (e) => console.log(e.cause?.code ?? e.message))"`,
      { onOutput: (text) => nodeLines.push(text) },
      BACKGROUND_CONTEXT,
    );
    const timedOut = await env.exec('sleep 30', { timeout: 2 }, BACKGROUND_CONTEXT);
    const after = await env.exec('true', undefined, BACKGROUND_CONTEXT);
    await this.computer.stop('check');
    return {
      files,
      output,
      firstMs,
      pulled: await env.readTextFile('from-container.txt', BACKGROUND_CONTEXT),
      refused,
      allowed,
      allowedNode: nodeLines.join('').trim(),
      timedOut: timedOut.ok ? 'ok' : timedOut.error.code,
      after,
      running: this.ctx.container?.running,
      logs,
    };
  }
}

export const worker = {
  async fetch(_request: Request, env: Env): Promise<Response> {
    try {
      // The RPC stub's type hides that `run()` resolves to the object's result.
      const run = env.COMPUTER.get(env.COMPUTER.idFromName('spike')).run() as unknown as Promise<
        Record<string, unknown>
      >;
      return Response.json(await run);
    } catch (error) {
      return Response.json({ error: String(error), stack: error instanceof Error ? error.stack : '' }, { status: 500 });
    }
  },
};
export default worker;
