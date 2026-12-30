import { chmod, copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const picture = vi.hoisted(() => ({
  size: undefined as { width: number; height: number } | undefined,
  resized: [] as unknown[],
}));
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => {
      const image = {
        isEmpty: () => picture.size === undefined,
        getSize: () => picture.size,
        resize: (options: unknown) => {
          picture.resized.push(options);
          return image;
        },
        toJPEG: () => Buffer.from('j'),
      };
      return image;
    },
  },
  systemPreferences: {
    isTrustedAccessibilityClient: () => true,
    getMediaAccessStatus: () => 'granted',
  },
}));

import { createMacOsComputerUseBackend } from '../../src/adapters/macos/computerUseBackend';

const directories: string[] = [];

async function helper(
  invalidRecording = false,
  stopDelayMs = 0,
  sensitiveInput = true,
  stopFailure?: string,
): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-helper-test-'));
  directories.push(directory);
  const executable = path.join(directory, 'helper');
  await writeFile(
    executable,
    `#!${process.execPath}
const operation = process.argv[2];
require('node:fs').appendFileSync(${JSON.stringify(path.join(directory, 'runs'))}, operation + ' ' + require('node:path').basename(process.argv[1]) + '\\n');
if (operation === 'listen') {
  let asked = -1;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    if (asked < 0 && JSON.parse(line).payload.deaf) {
      console.log(JSON.stringify({ ok: false, error: 'Screen Recording permission is not granted.' }));
      process.exit(1);
    }
    asked += 1;
    const sound = asked === 2 ? { sound: 'UklGRg==' } : {};
    console.log(JSON.stringify({ ok: true, result: asked === 0 ? { listening: true } : sound }));
    require('node:fs').writeFileSync(${JSON.stringify(path.join(directory, 'listener'))}, String(process.pid));
  });
  return;
}
const recordingPath = ${JSON.stringify(invalidRecording ? '/foreign/recording.mp4' : path.join(os.tmpdir(), 'po-computer-use', 'grant', 'recording.mp4'))};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const payload = JSON.parse(input || '{}');
  if (operation === 'background_open') {
    console.log(JSON.stringify({ok:true,result:{generation:1234}})); return;
  }
  if (operation === 'background_observe') {
    console.log(JSON.stringify({ok:true,result:{elements:[{ref:'0',role:'AXTextField',enabled:true,secure:false,label:'Search',fingerprint:'a'.repeat(64),actions:['set_value','press','focus']} ]}}));return;
  }
  if (operation === 'background_act') {
    if (payload.generation !== 1234 || payload.fingerprint !== 'a'.repeat(64) || payload.request.value === 'uncertain') process.exit(1);
    console.log(JSON.stringify({ok:true,result:{applied:true}}));return;
  }
  if (operation === 'record') {
    setInterval(() => {}, 1000);
    process.on('SIGINT', () => {
      require('node:fs').writeFileSync(${JSON.stringify(path.join(directory, 'finalizing'))}, '1');
      setTimeout(() => {
        if (${JSON.stringify(stopFailure ?? null)} !== null) {
          console.log(JSON.stringify({ ok: false, error: ${JSON.stringify(stopFailure ?? '')} }));
          process.exit(1);
        }
        console.log(JSON.stringify({ ok: true, result: { stopped: true, artifact: { kind: 'screen_recording', path: recordingPath, contentType: 'video/mp4', audioScope: 'target_application' } } }));
        process.exit(0);
      }, ${stopDelayMs});
    });
    console.log(JSON.stringify({ ok: true, result: { recording: true, audioScope: 'target_application' } }));
    if (payload.payload?.writerFailure === true) {
      setTimeout(() => {
        console.log(JSON.stringify({ ok: false, error: 'Writer rejected a sample.' }));
        process.exit(1);
      }, 5);
    }
    if (payload.payload?.autoStop === true) {
      setTimeout(() => {
        console.log(JSON.stringify({ ok: true, result: { stopped: true, artifact: { kind: 'screen_recording', path: recordingPath, contentType: 'video/mp4', audioScope: 'target_application' } } }));
        process.exit(0);
      }, 5);
    }
    return;
  }
  if (operation === 'observe' && payload.request?.delay === true) {
    setInterval(() => {}, 1000);
    return;
  }
  if (operation === 'observe' && payload.request?.fail !== undefined) {
    const failure = payload.request.fail;
    if (failure.raw !== undefined) process.stdout.write(failure.raw);
    else process.stdout.write(JSON.stringify({ ok: false, error: failure.error ?? 'failed', code: failure.code }) + '\\n');
    process.exit(failure.exit ?? 1);
  }
  if (operation === 'observe') {
    console.log(JSON.stringify({ ok: true, result: { snapshotId: 'snapshot-1', elements: [], openApps: ['Notes', 7], screenshot: { mimeType: 'image/png', data: 'cG5n' } } }));
    return;
  }
  if (operation === 'act') require('node:fs').writeFileSync(${JSON.stringify(path.join(directory, 'acted'))}, '1');
  if (operation === 'act' && payload.request?.delay === true) {
    setInterval(() => {}, 1000);
    return;
  }
  console.log(JSON.stringify({ ok: true, result: operation === 'probe' ? { protocolVersion: 1, architecture: 'arm64', sensitiveInput: ${sensitiveInput} } : payload }));
});
`,
  );
  await chmod(executable, 0o755);
  for (const name of ['po-computer-use-sound', 'po-computer-use-recorder'])
    await copyFile(executable, path.join(directory, name));
  return executable;
}

async function fakeCli(mode = 'normal'): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-cli-test-'));
  directories.push(directory);
  const executable = path.join(directory, 'agent-desktop');
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
fs.appendFileSync(${JSON.stringify(path.join(directory, 'log'))}, JSON.stringify(args) + '\\n');
const out = (command, ok, data, error) => console.log(JSON.stringify({ version: '2.6', ok, command, ...(ok ? { data } : { error }) }));
const c = args[0];
if (c === 'version') out('version', true, { os: 'macos', target: 'aarch64', version: '1.3.1' });
else if (c === 'session' && args[1] === 'start') out('session', true, { session_id: 'run-1-2-3', trace: 'off', artifacts: 'events', rendered: true });
else if (c === 'session' && args[1] === 'end') out('session', true, { session_id: 'run-1-2-3', ended_at: 1 });
else if (c === 'session') out('session', true, { sessions: [] });
else if (c === 'list-apps') out('list-apps', true, { apps: [{ pid: 123, bundle_id: mode === 'otherbundle' ? 'com.evil' : 'com.example.fixture', process_instance: (mode === 'restart' && fs.existsSync(${JSON.stringify(path.join(directory, 'snapped'))})) || (mode === 'lateflip' && fs.readFileSync(${JSON.stringify(path.join(directory, 'log'))}, 'utf8').split('\\n').filter((l) => l.startsWith('["list-apps"')).length >= 5) ? 'p2' : 'p1' }, ...(mode === 'duplicateApp' ? [{ pid: 124, bundle_id: 'com.example.fixture', process_instance: 'other-instance' }] : [])] });
else if (c === 'list-windows') out('list-windows', true, [{ id: 'w-42', title: mode === 'retitled' ? 'Other' : 'Fixture Window', app_name: 'Fixture', pid: 123, process_instance: (mode === 'restart' && fs.existsSync(${JSON.stringify(path.join(directory, 'snapped'))})) || (mode === 'lateflip' && fs.readFileSync(${JSON.stringify(path.join(directory, 'log'))}, 'utf8').split('\\n').filter((l) => l.startsWith('["list-apps"')).length >= 5) ? 'p2' : 'p1', visible: true }, ...(mode === 'duplicateApp' ? [{ id: 'w-43', title: 'Other Window', app_name: 'Fixture', pid: 124, process_instance: 'other-instance', visible: true }] : [])]);
else if (c === 'snapshot') {
  fs.writeFileSync(${JSON.stringify(path.join(directory, 'snapped'))}, '1');
  out('snapshot', true, { app: 'Fixture', window: { id: 'w-42', title: 'Fixture Window' }, snapshot_id: 's1', complete: true, tree: { role: 'window', children: [{ ref_id: '@s1:e1', role: 'button', name: 'Go', available_actions: ['Click'], ...(mode.startsWith('secure') || mode === 'lateflip' ? { states: ['secure'] } : {}) }] } });
} else if (c === 'click') out('click', true, { disposition: { delivery: 'delivered_verified' } });
else if (c === 'set-value') { fs.appendFileSync(${JSON.stringify(path.join(directory, 'delivered'))}, fs.readFileSync(0, 'utf8')); out('set-value', true, { disposition: { delivery: 'delivered_verified' } }); }
else if (c === 'screenshot') {
  if (!args.includes('--window-id=w-42')) process.exit(2);
  if (mode === 'duplicateApp' && args.some((arg) => arg.startsWith('--app='))) {
    out('screenshot', false, undefined, { code: 'AMBIGUOUS_TARGET', disposition: { delivery: 'not_delivered' } });
    process.exit(1);
  }
  const file = args.at(-1);
  fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'));
  out('screenshot', true, { path: file, format: 'png', width: 1, height: 1 });
} else process.exit(2);
`,
    { mode: 0o700 },
  );
  return executable;
}

const approvedTarget = {
  applicationName: 'Fixture',
  bundleId: 'com.example.fixture',
  processId: 123,
  windowId: '42',
  windowTitle: 'Fixture Window',
};
const grant = { sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10 };

afterEach(async () => {
  await rm(path.join(os.tmpdir(), 'po-computer-use', 'grant'), { recursive: true, force: true });
  await Promise.all(directories.splice(0).map(async (directory) => rm(directory, { recursive: true, force: true })));
});

describe('macOS computer-use backend', () => {
  it('maps whole-desktop typing to the Swift value field without trimming', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({ ...grant, payload: { target: { scope: 'desktop' } } });
    try {
      const text = '  🌍\nfixture  ';
      const typed = { kind: 'type', elementRef: '1', snapshotId: 's' };
      const result = await backend.act({ ...grant, sequence: 1, payload: { ...typed, text } });
      expect((result as { request: unknown }).request).toEqual({ ...typed, value: text });
    } finally {
      await backend.stop({ ...grant, reason: 'requested' });
    }
  });
  it('names the open apps of the whole desktop', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({ ...grant, payload: { target: { scope: 'desktop' } } });
    try {
      expect(await backend.observe({ ...grant, payload: {} })).toMatchObject({ openApps: ['Notes'] });
    } finally {
      await backend.stop({ ...grant, reason: 'requested' });
    }
  });
  it('finalizes capture before sensitive input and seals later observations and grants', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({
      sessionId: 'session',
      grantId: 'grant',
      runId: 'run',
      expiresAt: 10,
      payload: { target: { bundleId: 'com.example.fixture' } },
    });
    try {
      await expect(
        backend.act({
          sessionId: 'session',
          grantId: 'grant',
          sequence: 1,
          payload: { kind: 'set_value', value: 'synthetic-secret', sensitiveBundleId: 'com.other.app' },
        }),
      ).rejects.toThrow('Sensitive computer input failed');
      await backend.act({
        sessionId: 'session',
        grantId: 'grant',
        sequence: 1,
        payload: { kind: 'set_value', value: 'synthetic-secret', sensitiveBundleId: 'com.example.fixture' },
      });
      await expect(backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} })).rejects.toThrow('sealed');
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
    await expect(
      backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} }),
    ).rejects.toThrow('sealed');
  });

  it('refuses secret delivery through a legacy native helper without recipient enforcement', async () => {
    const executable = await helper(false, 0, false);
    const backend = createMacOsComputerUseBackend({ helperPath: executable });
    await backend.activate({
      sessionId: 'session',
      grantId: 'grant',
      runId: 'run',
      expiresAt: 10,
      payload: { target: { bundleId: 'com.example.fixture' } },
    });
    try {
      await expect(
        backend.act({
          sessionId: 'session',
          grantId: 'grant',
          sequence: 1,
          payload: { kind: 'set_value', value: 'synthetic-secret', sensitiveBundleId: 'com.example.fixture' },
        }),
      ).rejects.toThrow('Sensitive computer input failed');
      await expect(stat(path.join(path.dirname(executable), 'acted'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
  });

  it('does not deliver sensitive input cancelled while recording is being finalized', async () => {
    const executable = await helper(false, 500);
    const backend = createMacOsComputerUseBackend({ helperPath: executable });
    await backend.activate({
      sessionId: 'session',
      grantId: 'grant',
      runId: 'run',
      expiresAt: 10,
      payload: { target: { bundleId: 'com.example.fixture' } },
    });
    const controller = new AbortController();
    try {
      const action = backend.act({
        sessionId: 'session',
        grantId: 'grant',
        sequence: 1,
        payload: { kind: 'set_value', value: 'synthetic-secret', sensitiveBundleId: 'com.example.fixture' },
        signal: controller.signal,
      });
      let finalizing = false;
      for (let attempts = 0; attempts < 100 && !finalizing; attempts += 1) {
        finalizing = await stat(path.join(path.dirname(executable), 'finalizing')).then(
          () => true,
          () => false,
        );
        if (!finalizing) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(finalizing).toBe(true);
      controller.abort();
      await expect(action).rejects.toThrow('Sensitive computer input failed');
      await expect(stat(path.join(path.dirname(executable), 'acted'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
  });

  it('refuses to deliver sensitive input when capture cannot be finalized safely', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(true) });
    await backend.activate({
      sessionId: 'session',
      grantId: 'grant',
      runId: 'run',
      expiresAt: 10,
      payload: { target: { bundleId: 'com.example.fixture' } },
    });
    try {
      await expect(
        backend.act({
          sessionId: 'session',
          grantId: 'grant',
          sequence: 1,
          payload: { kind: 'set_value', value: 'synthetic-secret', sensitiveBundleId: 'com.example.fixture' },
        }),
      ).rejects.toThrow();
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' }).catch(() => undefined);
    }
  });
  it('starts no recorder and writes no recording unless record was approved', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    const grantId = 'grant-' + crypto.randomUUID();
    const input = { sessionId: 'session', grantId, runId: 'run', expiresAt: undefined };
    const payload = { target: { scope: 'desktop' }, access: ['see', 'control'] };
    const staging = path.join(os.tmpdir(), 'po-computer-use', grantId);
    await expect(backend.activate({ ...input, payload })).resolves.toEqual({
      recording: false,
    });
    await expect(stat(staging)).rejects.toThrow('ENOENT');
    await expect(backend.observe({ ...input, payload: {} })).resolves.toMatchObject({ snapshotId: 'snapshot-1' });
    await expect(backend.stop({ ...input, reason: 'requested' })).resolves.toEqual({ stopped: true });
    await expect(stat(staging)).rejects.toThrow('ENOENT');
    await expect(backend.observe({ ...input, payload: {} })).rejects.toThrow('not active for this grant');
  });
  it('listens only when asked, and stops with the switch and with the access', async () => {
    const helperPath = await helper();
    const backend = createMacOsComputerUseBackend({ helperPath });
    const grant = { sessionId: 'session', grantId: 'grant-hear' };
    const payload = { target: { scope: 'desktop' }, access: ['see', 'control', 'hear'] };
    const running = async () => {
      const pid = Number(await readFile(path.join(path.dirname(helperPath), 'listener'), 'utf8'));
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    await backend.activate({ ...grant, runId: 'run', expiresAt: undefined, payload });
    await expect(readFile(path.join(path.dirname(helperPath), 'listener'))).rejects.toThrow('ENOENT');
    await expect(backend.hear!({ ...grant, on: true })).resolves.toEqual({});
    await expect(backend.hear!({ ...grant, on: true })).resolves.toEqual({ sound: 'UklGRg==' });
    expect(await running()).toBe(true);
    await expect(backend.hear!({ ...grant, on: false })).resolves.toEqual({});
    await vi.waitFor(async () => expect(await running()).toBe(false));
    await expect(backend.hear!({ ...grant, on: true })).resolves.toEqual({});
    expect(await running()).toBe(true);
    await backend.stop({ ...grant, reason: 'requested' });
    await vi.waitFor(async () => expect(await running()).toBe(false));
    await expect(backend.hear!({ ...grant, on: true })).resolves.toEqual({});
    expect(await running()).toBe(false);
  });
  it('looks, listens and records from three different files, or macOS cuts them off', async () => {
    const helperPath = await helper();
    const backend = createMacOsComputerUseBackend({ helperPath });
    const grant = { sessionId: 'session', grantId: 'grant-files' };
    const payload = { target: { scope: 'desktop' }, access: ['see', 'hear', 'record'] };
    await backend.activate({ ...grant, runId: 'run', expiresAt: undefined, payload });
    await backend.hear!({ ...grant, on: true });
    await backend.observe({ ...grant, payload: {} });
    await backend.stop({ ...grant, reason: 'requested' }).catch(() => undefined);
    const runs = (await readFile(path.join(path.dirname(helperPath), 'runs'), 'utf8')).trim().split('\n');
    expect(runs).toContain('record po-computer-use-recorder');
    expect(runs).toContain('listen po-computer-use-sound');
    expect(runs).toContain('observe helper');
  });
  it('says why it cannot listen', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    const grant = { sessionId: 'session', grantId: 'grant-deaf' };
    const payload = { target: { scope: 'desktop' }, access: ['see', 'control', 'hear'], deaf: true };
    await backend.activate({ ...grant, runId: 'run', expiresAt: undefined, payload });
    await expect(backend.hear!({ ...grant, on: true })).resolves.toEqual({
      soundFailed: 'Screen Recording permission is not granted.',
    });
    await backend.stop({ ...grant, reason: 'requested' });
  });
  it('reports an asynchronous writer failure before stop and never returns a saved receipt', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    const input = { sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: undefined };
    const payload = { target: { scope: 'desktop' }, access: ['see', 'record'], writerFailure: true };
    await backend.activate({ ...input, payload });
    await vi.waitFor(() => expect(backend.recordingStatus!('grant')).toBe('error'));
    await expect(backend.observe({ ...input, payload: {} })).resolves.toMatchObject({
      recordingEnded: true,
      recordingFailed: true,
    });
    await expect(backend.stop({ ...input, reason: 'requested' })).rejects.toThrow('Writer rejected a sample.');
  });
  it('reports a recording that stopped by itself while access continues', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    const input = { sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: undefined };
    const payload = { target: { scope: 'desktop' }, access: ['see', 'record'] };
    await backend.activate({ ...input, payload });
    expect(backend.recordingStatus!('grant')).toBe('active');
    expect(backend.recordingStatus!('other')).toBeUndefined();
    await expect(backend.observe({ ...input, payload: {} })).resolves.not.toHaveProperty('recordingEnded');
    await backend.stop({ ...input, reason: 'requested' });
    await rm(path.join(os.tmpdir(), 'po-computer-use', 'grant'), { recursive: true, force: true });
    await backend.activate({ ...input, payload: { ...payload, autoStop: true } });
    await vi.waitFor(async () =>
      expect(await backend.observe({ ...input, payload: {} })).toMatchObject({ recordingEnded: true }),
    );
    expect(backend.recordingStatus!('grant')).toBe('ended');
    await expect(backend.stop({ ...input, reason: 'requested' })).resolves.toMatchObject({
      stopped: true,
      artifact: { kind: 'screen_recording' },
    });
  });
  it('sends the model a small JPEG and never enlarges a picture', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    const input = { sessionId: 'session', grantId: 'grant-small', runId: 'run', expiresAt: undefined };
    await backend.activate({ ...input, payload: { target: { scope: 'desktop' }, access: ['see'] } });
    try {
      picture.size = { width: 3136, height: 2000 };
      await expect(backend.observe({ ...input, payload: {} })).resolves.toMatchObject({
        screenshot: { mimeType: 'image/jpeg', data: Buffer.from('j').toString('base64') },
      });
      expect(picture.resized).toEqual([{ width: 1568, quality: 'good' }]);
      picture.size = { width: 800, height: 600 };
      await backend.observe({ ...input, payload: {} });
      expect(picture.resized).toHaveLength(1);
    } finally {
      picture.size = undefined;
      picture.resized.length = 0;
      await backend.stop({ ...input, reason: 'requested' });
    }
  });
  it('rejects unrecorded access when the helper cannot run', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: path.join(os.tmpdir(), 'missing-po-helper') });
    const input = { sessionId: 'session', grantId: 'grant-see', runId: 'run', expiresAt: undefined };
    await expect(backend.activate({ ...input, payload: { access: ['see'] } })).rejects.toThrow();
    await expect(backend.stop({ ...input, reason: 'requested' })).resolves.toEqual({ stopped: false });
  });
  it('rejects activation when the recording helper cannot be spawned', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: path.join(os.tmpdir(), 'missing-po-helper') });
    await expect(
      backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} }),
    ).rejects.toThrow();
  });

  it('rejects activation when the recording helper is not executable', async () => {
    const executable = await helper();
    await chmod(path.join(path.dirname(executable), 'po-computer-use-recorder'), 0o644);
    const backend = createMacOsComputerUseBackend({ helperPath: executable });
    await expect(
      backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} }),
    ).rejects.toThrow();
  });
  it('requires a successful helper probe before reporting the native adapter', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await expect(backend.status()).resolves.toMatchObject({
      accessibility: true,
      screenRecording: 'granted',
      nativeAdapter: 'available',
      probe: { protocolVersion: 1, architecture: 'arm64' },
    });
  });

  it('removes failed native recording staging without disclosing its invalid path', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(true) });
    await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
    const stopped = backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    await expect(stopped).rejects.toThrow('The native recording could not be finalized: Invalid recording location.');
    await expect(stopped).rejects.not.toThrow('/foreign');
    await expect(stat(path.join(os.tmpdir(), 'po-computer-use', 'grant'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('names the helper failure when a native recording cannot be finalized', async () => {
    const backend = createMacOsComputerUseBackend({
      helperPath: await helper(false, 0, true, 'The writer could not finish the recording.'),
    });
    await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
    await expect(backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' })).rejects.toThrow(
      'The native recording could not be finalized: Recording finalization failed: The writer could not finish the recording.',
    );
    await expect(stat(path.join(os.tmpdir(), 'po-computer-use', 'grant'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('keeps the recording grant bound and returns a typed target-audio artifact', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await expect(
      backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} }),
    ).resolves.toEqual({ recording: true, audioScope: 'target_application' });
    await expect(backend.observe({ sessionId: 'other', grantId: 'grant', payload: {} })).rejects.toThrow(
      'not active for this grant',
    );
    await expect(backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' })).resolves.toEqual({
      stopped: true,
      artifact: {
        kind: 'screen_recording',
        path: path.join(os.tmpdir(), 'po-computer-use', 'grant', 'recording.mp4'),
        contentType: 'video/mp4',
        audioScope: 'target_application',
      },
    });
  });

  it('rejects a second activation while asynchronous staging is in progress', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    const input = { sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} };
    const activation = backend.activate(input);
    try {
      await expect(backend.activate(input)).rejects.toThrow('already active');
      await activation;
    } finally {
      await activation.catch(() => undefined);
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
  });

  it('normalizes the approved window screenshot even with another instance of the same app', async () => {
    const backend = createMacOsComputerUseBackend({
      helperPath: await helper(),
      agentDesktopPath: await fakeCli('duplicateApp'),
    });
    await backend.activate({
      sessionId: 'session',
      grantId: 'grant',
      runId: 'run',
      expiresAt: 10,
      payload: {
        target: {
          applicationName: 'Fixture',
          bundleId: 'com.example.fixture',
          processId: 123,
          windowId: '42',
          windowTitle: 'Fixture Window',
        },
      },
    });

    await expect(backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} })).resolves.toEqual({
      runId: 'run',
      snapshotId: 's1',
      targetGeneration: '123:42',
      applicationName: 'Fixture',
      bundleId: 'com.example.fixture',
      windowTitle: 'Fixture Window',
      elements: [
        {
          ref: '@s1:e1',
          role: 'button',
          label: 'Go',
          enabled: true,
          secure: false,
          actions: ['press', 'perform'],
          nativeActions: ['AXPress'],
        },
      ],
      screenshot: { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' },
    });
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
  });
  it('retains an artifact when recording finishes before stop is requested', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({
      sessionId: 'session',
      grantId: 'grant',
      runId: 'run',
      expiresAt: 10,
      payload: { autoStop: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'expired' })).resolves.toMatchObject({
      stopped: true,
      artifact: { audioScope: 'target_application' },
    });
  });
  it('terminates an in-flight semantic helper request when cancelled', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
    const controller = new AbortController();
    const observation = backend.observe({
      sessionId: 'session',
      grantId: 'grant',
      payload: { delay: true },
      signal: controller.signal,
    });
    controller.abort();
    await expect(observation).rejects.toThrow('cancelled');
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
  });

  it.each(['stale_request', 'unsupported_action', 'action_unconfirmed'])(
    'maps the structured %s failure on a nonzero exit to a typed error',
    async (code) => {
      const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
      await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
      await expect(
        backend.observe({ sessionId: 'session', grantId: 'grant', payload: { fail: { code } } }),
      ).rejects.toMatchObject({ code, message: 'failed' });
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    },
  );

  it.each([
    ['unknown code', { code: 'outcome_uncertain' }],
    ['permission code', { code: 'permission_required_on_mac' }],
    ['target_lost code', { code: 'target_lost' }],
    ['no code', {}],
    ['exit zero', { code: 'stale_request', exit: 0 }],
    ['malformed output', { raw: '{"ok":false,"code":"target_lost"', code: 'x' }],
    ['ok true on nonzero exit', { raw: '{"ok":true,"result":{}}\\n' }],
    ['oversized message', { code: 'stale_request', error: 'x'.repeat(1000) }],
  ])('keeps %s as an untyped failure', async (_name, fail) => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
    const failure = await backend.observe({ sessionId: 'session', grantId: 'grant', payload: { fail } }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { code?: unknown }).code).toBeUndefined();
    if (_name === 'unknown code' || _name === 'no code' || _name.endsWith('code'))
      expect((failure as Error).message).toBe('failed');
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
  });

  it('terminates in-flight semantic actions when the grant stops', async () => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper() });
    await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
    const action = backend.act({ sessionId: 'session', grantId: 'grant', sequence: 1, payload: { delay: true } });
    const rejection = expect(action).rejects.toThrow();
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'expired' });
    await rejection;
  });

  it.each([true, false])('routes approved-window actions and records only with consent=%s', async (traceConsent) => {
    const cli = await fakeCli();
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(), agentDesktopPath: cli });
    await backend.activate({ ...grant, payload: { target: approvedTarget, traceConsent } });
    try {
      const state = (await backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} })) as {
        elements: { ref: string }[];
      };
      expect(state.elements[0]?.ref).toBe('@s1:e1');
      await expect(
        backend.act({
          sessionId: 'session',
          grantId: 'grant',
          sequence: 1,
          payload: { kind: 'press', snapshotId: 's1', elementRef: '@s1:e1' },
        }),
      ).resolves.toMatchObject({ applied: true });
      await expect(
        backend.act({
          sessionId: 'session',
          grantId: 'grant',
          sequence: 2,
          payload: { kind: 'press', snapshotId: 'old', elementRef: '@old:e1' },
        }),
      ).rejects.toThrow('older observation');
      await expect(stat(path.join(path.dirname(cli), 'acted'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await expect(
        backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' }),
      ).resolves.toMatchObject({
        stopped: true,
        artifact: { kind: 'screen_recording' },
        ...(traceConsent
          ? {
              trace: { kind: 'trace_jsonl' },
              windows: [{ kind: 'window_png', sequence: 1, width: 1, height: 1 }],
            }
          : {}),
      });
      const trace = path.join(os.tmpdir(), 'po-computer-use', 'grant', 'trace.jsonl');
      if (traceConsent) {
        expect(JSON.parse((await readFile(trace, 'utf8')).trim())).toMatchObject({
          event: 'action',
          sequence: 1,
          outcome: 'succeeded',
        });
      } else await expect(stat(trace)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('fails closed when the approved title or bundle no longer matches at activation', async () => {
    for (const mode of ['retitled', 'otherbundle']) {
      const backend = createMacOsComputerUseBackend({
        helperPath: await helper(),
        agentDesktopPath: await fakeCli(mode),
      });
      await expect(backend.activate({ ...grant, payload: { target: approvedTarget } })).rejects.toThrow(
        'no longer available',
      );
    }
  });

  it('fails closed when the process instance changes before an action', async () => {
    const backend = createMacOsComputerUseBackend({
      helperPath: await helper(),
      agentDesktopPath: await fakeCli('restart'),
    });
    await backend.activate({ ...grant, payload: { target: approvedTarget } });
    try {
      await expect(backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} })).rejects.toThrow(
        'no longer available',
      );
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
  });

  const secure = {
    kind: 'set_value',
    snapshotId: 's1',
    elementRef: '@s1:e1',
    value: 'synthetic-secret',
    sensitiveBundleId: 'com.example.fixture',
  };

  it('seals capture then writes a sensitive value to the pinned secure field', async () => {
    const cli = await fakeCli('secure');
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(), agentDesktopPath: cli });
    await backend.activate({ ...grant, payload: { target: approvedTarget } });
    await backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} });
    await expect(
      backend.act({ sessionId: 'session', grantId: 'grant', sequence: 1, payload: { ...secure } }),
    ).resolves.toEqual({ applied: true });
    await expect(readFile(path.join(path.dirname(cli), 'delivered'), 'utf8')).resolves.toBe('synthetic-secret');
    await expect(backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} })).rejects.toThrow('sealed');
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
  });

  it('denies plaintext writes to a secure field', async () => {
    const cli = await fakeCli('secure');
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(), agentDesktopPath: cli });
    await backend.activate({ ...grant, payload: { target: approvedTarget } });
    await backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} });
    try {
      const { sensitiveBundleId: _omit, ...plain } = secure;
      await expect(
        backend.act({ sessionId: 'session', grantId: 'grant', sequence: 1, payload: plain }),
      ).rejects.toThrow('does not accept');
      await expect(stat(path.join(path.dirname(cli), 'delivered'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
  });

  it('refuses a sensitive write for a bundle other than the approved one or a stale ref', async () => {
    const cli = await fakeCli('secure');
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(), agentDesktopPath: cli });
    await backend.activate({ ...grant, payload: { target: approvedTarget } });
    await backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} });
    try {
      for (const payload of [
        { ...secure, sensitiveBundleId: 'com.other.app' },
        { ...secure, kind: 'type', text: 'x' },
      ])
        await expect(backend.act({ sessionId: 'session', grantId: 'grant', sequence: 1, payload })).rejects.toThrow(
          'Sensitive computer input failed',
        );
      await expect(
        backend.act({
          sessionId: 'session',
          grantId: 'grant',
          sequence: 2,
          payload: { ...secure, snapshotId: 'old', elementRef: '@old:e1' },
        }),
      ).rejects.toThrow('older observation');
      await expect(stat(path.join(path.dirname(cli), 'delivered'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' });
    }
  });

  it('does not deliver when the owner changes after capture is finalized', async () => {
    const cli = await fakeCli('lateflip');
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(), agentDesktopPath: cli });
    await backend.activate({ ...grant, payload: { target: approvedTarget } });
    await backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} });
    await expect(
      backend.act({ sessionId: 'session', grantId: 'grant', sequence: 1, payload: { ...secure } }),
    ).rejects.toThrow('Sensitive computer input failed');
    await expect(stat(path.join(path.dirname(cli), 'delivered'))).rejects.toMatchObject({ code: 'ENOENT' });
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' }).catch(() => undefined);
  });

  it('does not deliver a cancelled sensitive write', async () => {
    const cli = await fakeCli('secure');
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(), agentDesktopPath: cli });
    await backend.activate({ ...grant, payload: { target: approvedTarget } });
    await backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} });
    const controller = new AbortController();
    controller.abort();
    await expect(
      backend.act({
        sessionId: 'session',
        grantId: 'grant',
        sequence: 1,
        payload: { ...secure },
        signal: controller.signal,
      }),
    ).rejects.toThrow('Sensitive computer input failed');
    await expect(stat(path.join(path.dirname(cli), 'delivered'))).rejects.toMatchObject({ code: 'ENOENT' });
    await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' }).catch(() => undefined);
  });
});
it.each([true, false])(
  'acknowledges a legacy seal only after synthetic recorder exit and valid receipt: %s',
  async (valid) => {
    const backend = createMacOsComputerUseBackend({ helperPath: await helper(!valid) });
    await backend.activate({ sessionId: 'session', grantId: 'grant', runId: 'run', expiresAt: 10, payload: {} });
    try {
      const result = backend.control!('grant', 'seal', { minEpoch: 7, keepActiveForInput: true });
      if (valid) await expect(result).resolves.toEqual({ event: 'seal_ack', epoch: 7 });
      else await expect(result).rejects.toThrow('Invalid recording location');
      await expect(backend.observe({ sessionId: 'session', grantId: 'grant', payload: {} })).rejects.toThrow('sealed');
    } finally {
      await backend.stop({ sessionId: 'session', grantId: 'grant', reason: 'requested' }).catch(() => undefined);
    }
  },
);

it('binds private fingerprints to the last background read, revokes individually and never replays an uncertain write', async () => {
  const helperPath = await helper();
  const native = createMacOsComputerUseBackend({ helperPath, agentDesktopPath: '/must-not-use-the-cursor' });
  const token = (n: number) => ({ sessionId: `s${n}`, grantId: `grant-${n}` });
  const open = (n: number) =>
    native.activate({
      ...token(n),
      runId: `r${n}`,
      payload: {
        target: {
          processId: n,
          windowId: String(n),
          applicationName: `App${n}`,
          bundleId: `app${n}`,
          windowTitle: 'Doc',
        },
        execution: 'background',
        access: ['see', 'control'],
      },
    });
  const read = async (n: number) =>
    (await native.observe({ ...token(n), payload: { includeScreenshot: false } })) as { snapshotId: string };
  const send = (n: number, snapshotId: string, value = 'test') =>
    native.act({ ...token(n), sequence: 1, payload: { kind: 'set_value', snapshotId, elementRef: '0', value } });
  const stop = (n: number) => native.stop({ ...token(n), reason: 'finished' });
  await open(1);
  await open(2);
  try {
    const [a, b] = await Promise.all([read(1), read(2)]);
    expect(a).toMatchObject({ elements: [{ actions: ['set_value'], value: '' }] });
    expect(JSON.stringify(a)).not.toContain('fingerprint');
    await expect(send(2, a.snapshotId)).rejects.toMatchObject({ code: 'stale_request' });
    const fresh = await read(1);
    await expect(send(1, a.snapshotId)).rejects.toMatchObject({ code: 'stale_request' });
    await expect(send(1, fresh.snapshotId)).resolves.toMatchObject({ applied: true });
    await expect(send(1, fresh.snapshotId)).rejects.toMatchObject({ code: 'stale_request' });
    await stop(1);
    await expect(read(1)).rejects.toThrow();
    await expect(send(2, b.snapshotId, 'uncertain')).rejects.toMatchObject({ code: 'outcome_uncertain' });
    const current = await read(2);
    expect(current).toMatchObject({ elements: [{ actions: [] }] });
    await expect(send(2, current.snapshotId)).rejects.toMatchObject({ code: 'outcome_uncertain' });
    const runs = await readFile(path.join(path.dirname(helperPath), 'runs'), 'utf8');
    expect(runs.match(/background_act /gu)).toHaveLength(2);
  } finally {
    await Promise.allSettled([stop(1), stop(2)]);
  }
});
