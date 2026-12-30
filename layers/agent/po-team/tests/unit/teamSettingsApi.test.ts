import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  PO_HOST_CONFIG_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
  createHostConfigService,
  createWorkspaceConfigService,
} from '@agimon-ai/po-config';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import hostRoute from '../../src/extensions/(backend)/api/team-settings/route.server';
import workspaceRoute from '../../src/extensions/workspaces/(backend)/api/team-settings/route.server';
import { testPath } from '../support/testPath';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const agentFile = (name: string, extra = '') =>
  `---\nname: ${name}\ndescription: The ${name} agent\n${extra}---\n\nDo the ${name} work.\n`;

function setup() {
  const home = temp('po-team-settings-home-');
  const workspace = temp('po-team-settings-repo-');
  write(path.join(home, '.agents', 'reviewer.md'), agentFile('reviewer', 'model: a/one\n'));
  write(path.join(workspace, '.pi', 'agents', 'scout.md'), agentFile('scout'));
  // A plugin agent has no file outside a session; a setting is what names it here.
  write(path.join(home, '.po', 'config.yaml'), 'subagents:\n  agents:\n    po-debugger:\n      model: b/two\n');
  write(path.join(workspace, '.po', 'config.yaml'), 'subagents:\n  agents:\n    reviewer:\n      thinking: high\n');
  return { home, workspace };
}

async function start(route: typeof hostRoute, scope: 'host' | 'workspace', api: Partial<PoApiContext>) {
  const fileSystem = createNodePlatform().env(api.homeDirectory!);
  const options = { fs: fileSystem, path: testPath, homeDirectory: api.homeDirectory!, environment: {} };
  const sources = new Map<unknown, unknown>([
    [PO_FS_CONTRACT, fileSystem],
    [PO_HOST_CONFIG_CONTRACT, createHostConfigService(options)],
  ]);
  if (api.workspaceRoot)
    sources.set(
      PO_WORKSPACE_CONFIG_CONTRACT,
      createWorkspaceConfigService({ ...options, workspaceRoot: api.workspaceRoot }),
    );
  const pluginScope = {
    resolve: (contract: unknown) => sources.get(contract),
  } as unknown as PoServerScopeService;
  const host = { scope, context: { environment: { HOME: api.homeDirectory } } } as unknown as PoServerHostService;
  const services = Context.make(PO_SERVER_SCOPE_CONTRACT, pluginScope).pipe(
    Context.add(Path.Path, testPath),
    Context.add(PO_SERVER_HOST_CONTRACT, host),
  );
  const mounted: PoApi = await Effect.runPromise(buildContribution(route, services as Context.Context<never>));
  expect(mounted.basePath).toBe('team-settings');
  return mounted.start({ scope, onNotice: vi.fn(), ...api } as unknown as PoApiContext);
}

const get = (pathname = '/agents', method = 'GET') => new Request(`http://localhost${pathname}`, { method });

describe('Team settings API', () => {
  it('lists user agents and configured names at host scope, and adds project agents in a workspace', async () => {
    const { home, workspace } = setup();

    const host = await start(hostRoute, 'host', { homeDirectory: home });
    expect(await (await host.fetch(get())).json()).toEqual({
      agents: [
        { name: 'po-debugger', description: '' },
        { name: 'reviewer', description: 'The reviewer agent', model: 'a/one' },
      ],
    });

    const repo = await start(workspaceRoute, 'workspace', {
      homeDirectory: home,
      workspaceId: 'ws-1',
      workspaceRoot: workspace,
    });
    const names = ((await (await repo.fetch(get())).json()) as { agents: { name: string }[] }).agents.map(
      (agent) => agent.name,
    );
    expect(names).toEqual(['po-debugger', 'reviewer', 'scout']);
  });

  it('answers only GET /agents', async () => {
    const { home } = setup();
    const host = await start(hostRoute, 'host', { homeDirectory: home });
    expect((await host.fetch(get('/other'))).status).toBe(404);
    expect((await host.fetch(get('/agents', 'POST'))).status).toBe(405);
  });
});
