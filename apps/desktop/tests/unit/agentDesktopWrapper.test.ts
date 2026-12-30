import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createAgentDesktopWrapper, probeAgentDesktop } from '../../src/adapters/macos/agentDesktopWrapper';

const directories: string[] = [];
const session = {
  stateRoot: os.tmpdir(),
  sessionId: 'run-1-2-3',
};

async function fakeCli(mode = 'normal') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-agent-desktop-wrap-'));
  directories.push(directory);
  const executable = path.join(directory, 'agent-desktop');
  const log = path.join(directory, 'log');
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, home: process.env.AGENT_DESKTOP_HOME, env: Object.keys(process.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING') }) + '\\n');
const out = (command, ok, data, error) => console.log(JSON.stringify({ version: '2.6', ok, command, ...(ok ? { data } : { error }) }));
const cmd = args[0];
if (cmd === 'version') out('version', true, { os: 'macos', target: 'aarch64', version: mode === 'oldversion' ? '1.3.0' : '1.3.1' });
else if (cmd === 'snapshot') {
  const app = mode === 'wrongapp' ? 'Other' : 'Notes';
  const id = mode === 'wrongwindow' ? 'w-9' : 'w-1';
  out('snapshot', true, { app, window: { id }, snapshot_id: 's1', complete: true, tree: { role: 'window', children: [
    { ref_id: '@s1:e1', role: 'button', name: 'Save', states: ['enabled'], value: 'secret' },
    { ref_id: '@other:e2', role: 'button', name: 'Foreign' },
    { role: 'group', children: [{ ref_id: '@s1:e3', role: 'textfield', value: 'hunter2' }, { ref_id: '@s1:e4', role: 'textfield', states: ['secure'] }] },
  ] } });
} else if (cmd === 'click') {
  const fail = (error, code = 1) => { out('click', false, undefined, { message: '/Users/x secret path', ...error }); process.exit(code); };
  if (mode === 'stale') fail({ code: 'STALE_REF', disposition: { delivery: 'not_delivered', retry: 'safe' } });
  if (mode === 'staleundisposed') fail({ code: 'STALE_REF' });
  if (mode === 'delivered') fail({ code: 'STALE_REF', disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } });
  if (mode === 'timeout') fail({ code: 'TIMEOUT', disposition: { delivery: 'delivery_uncertain' } });
  if (mode === 'unknown') fail({ code: 'WEIRD' });
  if (mode === 'zeroexit') { out('click', false, undefined, { code: 'STALE_REF', disposition: { delivery: 'not_delivered' } }); process.exit(0); }
  if (mode === 'successnonzero') { out('click', true, { disposition: { delivery: 'delivered_verified' } }); process.exit(1); }
  if (mode === 'crash') process.exit(3);
  if (mode === 'undelivered') out('click', true, { disposition: { delivery: 'not_delivered' } });
  else if (mode === 'garbage') console.log('nope');
  else out('click', true, { disposition: { delivery: 'delivered_verified' } });
} else if (cmd === 'type' || cmd === 'set-value') {
  const text = fs.readFileSync(0, 'utf8');
  if (text !== 'fixture only' || args.includes(text) || !args.includes('--stdin')) process.exit(1);
  out(cmd, true, { disposition: { delivery: 'delivered_unverified' } });
} else process.exit(2);
`,
    { mode: 0o700 },
  );
  return {
    executable,
    async calls() {
      const text = await readFile(log, 'utf8').catch(() => '');
      return text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { args: string[]; home?: string; env: string[] });
    },
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const window = { app: 'Notes', windowId: 'w-1' };

describe('agent-desktop wrapper', () => {
  it('probes the pinned version only', async () => {
    expect(await probeAgentDesktop((await fakeCli()).executable)).toEqual({
      version: '1.3.1',
    });
    await expect(probeAgentDesktop((await fakeCli('oldversion')).executable)).rejects.toMatchObject({
      code: 'desktop_unavailable',
    });
    await expect(probeAgentDesktop('agent-desktop')).rejects.toMatchObject({
      code: 'desktop_unavailable',
    });
  });

  it('snapshots one window with fixed arguments and returns only issued refs without values', async () => {
    const cli = await fakeCli();
    const wrapper = createAgentDesktopWrapper(cli.executable, session);
    const result = await wrapper.snapshot({ app: 'Notes', windowId: 'w-1' });
    expect(result.elements.map((e) => e.ref)).toEqual(['@s1:e1', '@s1:e3', '@s1:e4']);
    expect(JSON.stringify(result)).not.toMatch(/secret|hunter2|Foreign/u);
    const [call] = await cli.calls();
    expect(call).toEqual({
      args: ['snapshot', '--app=Notes', '--window-id=w-1', '-i', '--compact', '--session=run-1-2-3'],
      home: session.stateRoot,
      env: ['AGENT_DESKTOP_HOME'],
    });
  });

  it('rejects mismatched app or window in the snapshot and invalid targets', async () => {
    for (const mode of ['wrongapp', 'wrongwindow'])
      await expect(
        createAgentDesktopWrapper((await fakeCli(mode)).executable, session).snapshot(window),
      ).rejects.toMatchObject({ code: 'target_lost' });
    const wrapper = createAgentDesktopWrapper((await fakeCli()).executable, session);
    await expect(wrapper.snapshot({ app: '--headed', windowId: 'w-1 --x' })).rejects.toMatchObject({
      code: 'target_invalid',
    });
    await expect(wrapper.snapshot({ app: '', windowId: 'w-1' })).rejects.toMatchObject({ code: 'target_invalid' });
  });

  it('clicks only refs the session snapshot returned for the same window', async () => {
    const cli = await fakeCli();
    const wrapper = createAgentDesktopWrapper(cli.executable, session);
    await expect(wrapper.click({ ...window, ref: '@s1:e1' })).rejects.toMatchObject({ code: 'target_invalid' });
    await wrapper.snapshot(window);
    await expect(wrapper.click({ ...window, ref: '@other:e2' })).rejects.toMatchObject({ code: 'target_invalid' });
    await expect(wrapper.click({ app: 'Notes', windowId: 'w-2', ref: '@s1:e1' })).rejects.toMatchObject({
      code: 'target_invalid',
    });
    await expect(wrapper.click({ app: 'Mail', windowId: 'w-1', ref: '@s1:e1' })).rejects.toMatchObject({
      code: 'target_invalid',
    });
    expect(await wrapper.click({ ...window, ref: '@s1:e1' })).toEqual({
      applied: true,
      delivery: 'delivered_verified',
    });
    expect((await cli.calls()).at(-1)?.args).toEqual(['click', '@s1:e1', '--session=run-1-2-3']);
  });

  it('drills into an issued outline ref and refuses refs from outside that outline', async () => {
    const cli = await fakeCli();
    const wrapper = createAgentDesktopWrapper(cli.executable, session);
    await wrapper.snapshot({ ...window, skeleton: true });
    await expect(wrapper.snapshot({ ...window, root: '@other:e2' })).rejects.toMatchObject({ code: 'target_invalid' });
    await wrapper.snapshot({ ...window, root: '@s1:e1' });
    expect((await cli.calls()).map((call) => call.args)).toEqual([
      ['snapshot', '--app=Notes', '--window-id=w-1', '--skeleton', '--compact', '--session=run-1-2-3'],
      ['snapshot', '--root=@s1:e1', '-i', '--compact', '--session=run-1-2-3'],
    ]);
  });

  it('delivers ordinary type and value text via stdin and does not deliver text to secure refs', async () => {
    const cli = await fakeCli();
    const wrapper = createAgentDesktopWrapper(cli.executable, session);
    await wrapper.snapshot(window);
    await wrapper.act({ ...window, ref: '@s1:e3', action: { kind: 'type', text: 'fixture only' } });
    await wrapper.act({ ...window, ref: '@s1:e3', action: { kind: 'set_value', value: 'fixture only' } });
    await expect(
      wrapper.act({ ...window, ref: '@s1:e4', action: { kind: 'type', text: 'fixture only' } }),
    ).rejects.toMatchObject({ code: 'unsupported_action' });
    expect((await cli.calls()).slice(1).map((call) => call.args)).toEqual([
      ['type', '@s1:e3', '--stdin', '--session=run-1-2-3'],
      ['set-value', '@s1:e3', '--stdin', '--session=run-1-2-3'],
    ]);
  });

  it.each([
    ['stale', 'target_lost'],
    ['staleundisposed', 'outcome_uncertain'],
    ['delivered', 'outcome_uncertain'],
    ['timeout', 'outcome_uncertain'],
    ['unknown', 'outcome_uncertain'],
    ['zeroexit', 'target_lost'],
    ['successnonzero', 'outcome_uncertain'],
    ['crash', 'outcome_uncertain'],
    ['undelivered', 'outcome_uncertain'],
    ['garbage', 'outcome_uncertain'],
  ])('maps %s click failures to %s without forwarding diagnostics', async (mode, code) => {
    const wrapper = createAgentDesktopWrapper((await fakeCli(mode)).executable, session);
    await wrapper.snapshot(window);
    const error = await wrapper.click({ ...window, ref: '@s1:e1' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code });
    expect((error as Error).message).not.toMatch(/secret|\/Users/u);
  });

  it('supersedes refs on a newer snapshot and honours cancellation', async () => {
    const wrapper = createAgentDesktopWrapper((await fakeCli()).executable, session);
    await wrapper.snapshot(window);
    const controller = new AbortController();
    controller.abort();
    await expect(wrapper.click({ ...window, ref: '@s1:e1' }, controller.signal)).rejects.toMatchObject({
      code: 'request_cancelled',
    });
  });
});
