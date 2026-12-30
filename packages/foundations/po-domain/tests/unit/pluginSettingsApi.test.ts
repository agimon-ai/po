import fs from 'node:fs';
import os from 'node:os';

import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { createPluginSettingsApi } from '../../src/services/pluginSettingsApi';

const path = createNodePlatform().path;

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function mount(options: { withFs?: boolean; workspace?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-plugin-settings-api-')));
  temporaries.push(root);
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(path.join(root, '.po', 'domains.yaml'), 'domains:\n  coding:\n    plugins: []\n');
  const platform = createNodePlatform().env(root);
  const handler = createPluginSettingsApi(
    () => (options.withFs === false ? undefined : platform),
    async () => 'https://market.example',
    path,
  ).start({
    ...(options.workspace ? { scope: 'workspace', workspaceRoot: path.join(root, 'repo') } : { scope: 'host' }),
    homeDirectory: root,
    environment: {},
  } as unknown as PoApiContext);
  const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
    handler.fetch(
      new Request(`http://mount${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }),
      }),
    );
  return { root, send };
}

describe('plugin settings API', () => {
  it('answers 503 when the hub has no file system', async () => {
    expect((await mount({ withFs: false }).send('GET', '/view')).status).toBe(503);
  });

  it('reads the view and writes domains through validated JSON bodies', async () => {
    const { send } = mount();
    const view = (await (await send('GET', '/view')).json()) as { domains: Array<{ name: string }> };
    expect(view.domains.map((domain) => domain.name)).toEqual(['coding']);

    expect((await send('POST', '/domains', { name: 'research', description: 'Papers' })).status).toBe(200);
    expect((await send('POST', '/domains', { name: 'x', description: 'd'.repeat(501) })).status).toBe(400);
    expect((await send('POST', '/domains', { name: '' })).status).toBe(400);
    expect((await send('DELETE', '/domains', { name: 'research' })).status).toBe(200);

    expect((await send('POST', '/toggle', { plugin: 'missing', enabled: 'yes' })).status).toBe(400);
    expect((await send('POST', '/toggle', { plugin: 'missing', enabled: true })).status).toBe(404);
    expect((await send('POST', '/domain-plugins', { domain: 'coding', plugins: [] })).status).toBe(400);
    expect((await send('POST', '/domain-plugins', { domain: 'coding', plugins: [3] })).status).toBe(400);
    expect((await send('DELETE', '/domain-plugins', { domain: 'coding' })).status).toBe(400);
    expect((await send('DELETE', '/plugins', {})).status).toBe(400);
  });

  it('refuses malformed and oversized bodies and unknown routes', async () => {
    const { send } = mount();
    expect((await send('POST', '/domains', 'not json')).status).toBe(400);
    expect((await send('POST', '/domains', '[1]')).status).toBe(400);
    expect((await send('POST', '/domains', `"${'x'.repeat(70 * 1024)}"`)).status).toBe(413);
    expect((await send('GET', '/elsewhere')).status).toBe(404);
  });

  it('checks the zip body before reading it as a plugin', async () => {
    const { send } = mount();
    const zip = { 'content-type': 'application/zip' };
    expect((await send('POST', '/uploads/preview', new Uint8Array(), zip)).status).toBe(400);
    expect(
      (
        await send('POST', '/uploads/preview', new Uint8Array([1]), {
          ...zip,
          'content-length': String(7 * 1024 * 1024),
        })
      ).status,
    ).toBe(413);
    expect((await send('POST', '/uploads/preview', new TextEncoder().encode('not a zip'), zip)).status).toBe(422);
    expect((await send('POST', `/uploads?domains=${'d'.repeat(201)}`, new TextEncoder().encode('x'), zip)).status).toBe(
      400,
    );
  });

  it('serializes writes so a failed one does not block the next', async () => {
    const { send } = mount();
    const results = await Promise.all([
      send('POST', '/domains', { name: 'one' }),
      send('POST', '/domains', { name: 'one' }),
      send('POST', '/domains', { name: 'two' }),
    ]);
    expect(results.map((response) => response.status)).toEqual([200, 409, 200]);
  });

  it("writes a workspace mount's domains into that workspace and keeps uploads with the computer", async () => {
    const { root, send } = mount({ workspace: true });
    const hostYaml = fs.readFileSync(path.join(root, '.po', 'domains.yaml'), 'utf8');
    expect((await send('POST', '/domains', { name: 'research' })).status).toBe(200);
    expect(fs.readFileSync(path.join(root, 'repo', '.po', 'domains.yaml'), 'utf8')).toContain('research');
    expect(fs.readFileSync(path.join(root, '.po', 'domains.yaml'), 'utf8')).toBe(hostYaml);
    const view = (await (await send('GET', '/view')).json()) as { domains: { name: string }[] };
    expect(view.domains.map((domain) => domain.name)).toEqual(['coding', 'research']);
    const zip = { 'content-type': 'application/zip' };
    expect((await send('POST', '/uploads/preview', new TextEncoder().encode('x'), zip)).status).toBe(409);
    expect((await send('POST', '/uploads', new TextEncoder().encode('x'), zip)).status).toBe(409);
    expect((await send('DELETE', '/plugins', { plugin: 'notes' })).status).toBe(409);
  });
});
