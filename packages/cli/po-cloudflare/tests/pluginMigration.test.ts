import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readPresetsView } from '@agimon-ai/po-config/presets';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import { pluginActivation, seedPluginPresets } from '../src/composition/pluginActivation';
import { reloadPluginSessions } from '../src/composition/pluginMigration';

vi.mock('virtual:po-plugin-catalog', () => ({
  default: {
    layers: [
      ['team'],
      ['spreadsheet'],
      ['task', 'task', 'routine'],
      ['web-search'],
      ['template', 'backdrop-bamboo', 'template-advanced', 'template-desktop', 'template-elegant'],
      ['lang', 'lang-vi', 'lang-zh'],
      ['model-guidance'],
    ].map(([id, ...names]) => ({ id, packages: (names.length ? names : [id]).map((name) => '@agimon-ai/po-' + name) })),
  },
}));
const paths = createNodePlatform().path;
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), 'po-plugin-migration-'));
  homes.push(home);
  const fs = new NodeExecutionEnv({ cwd: home });
  const view = () => readPresetsView(fs, home, {}, undefined, paths);
  const layers = async () => (await view()).presets[0]?.layers.map(({ name }) => name);
  return { fs, home, view, layers };
}

it('seeds fresh defaults without granting opt-in capabilities', async () => {
  const f = await fixture();
  await seedPluginPresets(f.fs, f.home, paths);
  expect(await f.layers()).toEqual(['team', 'spreadsheet']);
});

it('reports native feedback only for explicit catalog visibility', async () => {
  const f = await fixture();
  const request = new Request('https://local.test/api/plugins/marketplace/catalog');
  for (const allowed of [undefined, false, true]) {
    const response = await pluginActivation(
      request,
      f.fs,
      f.home,
      paths,
      allowed === undefined ? {} : { nativeFeedbackVisible: async () => allowed },
    );
    expect(await response.json()).toMatchObject({ nativeFeedbackAllowed: allowed === true });
  }
});

it('bounds reload concurrency, drains failures and retries', async () => {
  let live = 0,
    peak = 0,
    calls = 0;
  const sessions = Array.from({ length: 21 }, (_, index) => index);
  const success = await reloadPluginSessions(sessions, async (index) => {
    calls++;
    peak = Math.max(peak, ++live);
    await Promise.resolve();
    live--;
    if (index === 4) throw new Error('offline');
  });
  expect(success).toBe(false);
  expect(calls).toBe(sessions.length);
  expect(peak).toBe(8);
  expect(await reloadPluginSessions(sessions, async () => undefined)).toBe(true);
});
