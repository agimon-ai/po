import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { apiContracts } from '../../../src/schemas/apiContracts';
import { createPlanModes } from '../../../src/services/planModes';
import { createPlanModesApi } from '../../../src/services/planModesApi';

let home: string;
let repo: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-modes-api-home-'));
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-modes-api-repo-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

function mount(context: Partial<PoApiContext>) {
  const platform = createNodePlatform();
  const options = {
    path: platform.path,
    fs: platform.env(repo),
    homeDirectory: home,
    environment: {},
    workspaceRoot: repo,
  };
  const modes = createPlanModes(true);
  const handler = createPlanModesApi(
    () => modes,
    () => options.fs,
    {
      path: options.path,
      hostConfig: () => createHostConfigService(options),
      workspaceConfig: () => createWorkspaceConfigService(options),
    },
  ).start({ homeDirectory: home, environment: {}, ...context } as PoApiContext);
  const call = async (method: string, body?: unknown) => {
    const response = await handler.fetch(
      new Request('http://po/modes', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    );
    return {
      status: response.status,
      body: (await response.json()) as {
        hash?: string;
        workspace?: { hash: string };
        modes?: unknown[];
        view?: { host: { hash: string }; modes: { label: string }[] };
      },
    };
  };
  return call;
}

const mode = { id: 'arch', label: 'Architecture', brief: 'Compare designs.' };

describe('plan modes API', () => {
  it('writes the file its mount names, never one the body names', async () => {
    const host = mount({ scope: 'host' });
    const workspace = mount({ scope: 'workspace', workspaceRoot: repo });

    await host('PUT', { ...mode, expectedHash: '', scope: 'workspace' });
    const read = await workspace('GET');
    await workspace('PUT', { ...mode, label: 'Repo', expectedHash: read.body.workspace!.hash });

    expect(fs.readFileSync(path.join(home, '.po', 'config.yaml'), 'utf8')).toContain('Architecture');
    expect(fs.readFileSync(path.join(repo, '.po', 'config.yaml'), 'utf8')).toContain('Repo');
    expect((await workspace('GET')).body.modes).toMatchObject([
      { id: 'arch', scope: 'workspace', overridesHost: true },
    ]);
  });

  it('answers a stale write with 409 and the current hash, and a bad one with 400', async () => {
    const host = mount({ scope: 'host' });
    await host('PUT', { ...mode, expectedHash: '' });

    const stale = await host('DELETE', { id: 'arch', expectedHash: '' });
    const reserved = await host('PUT', { ...mode, id: 'normal', expectedHash: '' });

    expect(stale.status).toBe(409);
    expect(stale.body.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(reserved.status).toBe(400);
  });

  it('answers a write after a hand edit with 409 and the reread list, so the page shows what changed', async () => {
    const host = mount({ scope: 'host' });
    const first = await host('PUT', { ...mode, expectedHash: '' });
    const hostFile = path.join(home, '.po', 'config.yaml');
    fs.writeFileSync(hostFile, fs.readFileSync(hostFile, 'utf8').replace('Architecture', 'Edited by hand'));

    const read = (first.body as { view: { host: { hash: string } } }).view.host.hash;
    const stale = await host('PUT', { ...mode, label: 'From the page', expectedHash: read });

    expect(stale.status).toBe(409);
    expect(stale.body.view?.modes.map((entry) => entry.label)).toEqual(['Edited by hand']);
    expect(stale.body.view?.host.hash).toBe(stale.body.hash);
    expect(fs.readFileSync(hostFile, 'utf8')).not.toContain('From the page');
  });
  it('limits request bytes before parsing or writing the config', async () => {
    const host = mount({ scope: 'host' });
    const result = await host('PUT', { ...mode, expectedHash: '', padding: '界'.repeat(23000) });
    expect(result.status).toBe(400);
    expect(fs.existsSync(path.join(home, '.po', 'config.yaml'))).toBe(false);
  });
  it('edits nothing from a session mount', async () => {
    expect((await mount({ scope: 'session' })('PUT', { ...mode, expectedHash: '' })).status).toBe(404);
  });

  it('declares every route for the owner only', () => {
    const routes = apiContracts.http.filter((contract) => contract.id.startsWith('plan.modes.'));
    expect(routes.map((contract) => [contract.method, contract.authentication])).toEqual([
      ['GET', 'owner'],
      ['PUT', 'owner'],
      ['DELETE', 'owner'],
    ]);
  });
});
