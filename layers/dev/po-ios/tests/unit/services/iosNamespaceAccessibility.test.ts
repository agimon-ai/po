import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { createProfileRuntime } from '@agimon-ai/po-profile';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { IosLease, IosPool } from '../../../src/services/devicePool/type';
import { createIosNamespace } from '../../../src/services/iosNamespace';
import type { IosProfileRuntime } from '../../../src/services/iosNamespace/type';
import type { HelperAction, HelperObservation, SimHelper } from '../../../src/services/simHelper/type';
import { createFakeSimctl } from '../../fixtures/fakeSimctl';

const APP_ID = 'com.example.app';
const ARTIFACT_DIRECTORY = '/a';
const SECRET_VALUE = 'private-ios-canary';

const LEASE: IosLease = {
  kind: 'simulator',
  leaseId: 'lease-1',
  udid: 'UDID-1',
  name: 'po-pool-1',
  acquiredAt: '2026-01-01T00:00:00.000Z',
};
const frame = (y: number) => ({ x: 0, y, width: 100, height: 40 });

const SCREEN: HelperObservation = {
  screen: { width: 400, height: 800 },
  truncated: false,
  elements: [
    { path: '0.0', role: 'Button', label: 'Buy now', id: 'buy', frame: frame(100) },
    { path: '0.1', role: 'Button', label: 'Buy later', frame: frame(200) },
    { path: '0.2', role: 'TextField', label: 'Search', frame: frame(300) },
  ],
};

function setup(
  observations: HelperObservation[] = [SCREEN],
  withHelper = true,
  kind: 'device' | 'simulator' = 'simulator',
  artifacts: string | null = ARTIFACT_DIRECTORY,
  profile?: IosProfileRuntime,
  signal = new AbortController().signal,
) {
  const actions: HelperAction[] = [];
  const written = new Map<string, string>();
  let index = 0;
  const helper: SimHelper = {
    probe: async () => ({ protocolVersion: 2, missing: [] }),
    observe: vi.fn(async () => observations[Math.min(index++, observations.length - 1)] as HelperObservation),
    act: async (_udid, action) => {
      actions.push(action);
    },
    inputTarget: vi.fn(async () => ({ bundleId: APP_ID })),
    forget: async () => undefined,
    dispose: async () => undefined,
  };
  const runner = { get: vi.fn(async () => helper), trackLaunched: vi.fn(), forget: vi.fn(), dispose: vi.fn() };
  let suppressed = false;
  const pool = {
    simctl: createFakeSimctl(),
    suppressSensitiveCapture: vi.fn(async () => {
      suppressed = true;
    }),
    assertCaptureAllowed: () => {
      if (suppressed) throw new Error('Capture suppressed');
    },
    helper: withHelper ? helper : undefined,
    ...(kind === 'device' && withHelper ? { deviceRunner: runner } : {}),
    resolveLease: async () => ({ ...LEASE, kind }),
    withLease: async <T>(_owner: string, _leaseId: string | undefined, work: (lease: IosLease) => Promise<T>) =>
      work({ ...LEASE, kind }),
  } as unknown as IosPool;
  const run: PoCodemodeRun = { sessionId: 's', signal, onDispose: () => undefined };
  const namespace = createIosNamespace({
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 's',

    owner: 's',
    pool: () => pool,
    profile: () => profile,
    files: {
      exists: async () => true,
      readBinary: async () => new Uint8Array(),
      writeText: async (filePath, text) => void written.set(filePath, text),
      size: async () => 0,
      directory: async (name) => (artifacts === null ? undefined : `${artifacts}/${name}`),
    },
  });
  const ios = namespace.bind(run) as Record<string, (input?: unknown) => Promise<unknown>>;
  return { ios, actions, helper, runner, written, pool };
}

describe('ios namespace accessibility', () => {
  it('rejects pre-aborted waits before observing or starting a device runner', async () => {
    const reason = new Error('cancelled');
    const { ios, helper, runner } = setup(
      [SCREEN],
      true,
      'device',
      ARTIFACT_DIRECTORY,
      undefined,
      AbortSignal.abort(reason),
    );
    await expect(ios.waitFor!({ label: 'Search' })).rejects.toBe(reason);
    await expect(ios.settle!()).rejects.toBe(reason);
    expect(runner.get).not.toHaveBeenCalled();
    expect(helper.observe).not.toHaveBeenCalled();
  });

  it('does not sleep or observe again if cancellation races the first snapshot', async () => {
    const controller = new AbortController();
    const { ios, helper } = setup([SCREEN], true, 'simulator', ARTIFACT_DIRECTORY, undefined, controller.signal);
    vi.mocked(helper.observe).mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'));
      return SCREEN;
    });
    const pending = ios.waitFor!({ label: 'Absent' });
    await expect(pending).rejects.toThrow('cancelled');
    expect(helper.observe).toHaveBeenCalledTimes(1);
  });

  describe.each(['simulator', 'device'] as const)('real profile and vault input via %s', (kind) => {
    it.each([
      ['declared env', '{{ env.NAME }}', 'Ada'],
      ['approved provider secret', '{{ secrets.PROVIDER }}', SECRET_VALUE],
      ['approved vault secret', '{{ secrets.TOKEN }}', SECRET_VALUE],
      ['missing alias', '{{ secrets.MISSING }}', null],
      ['missing env', '{{ env.MISSING }}', null],
      ['malformed Liquid', '{{ secrets.TOKEN', null],
      ['unsupported Liquid filter', '{{ secrets.TOKEN | upcase }}', null],
      ['vault target authorization denial', '{{ secrets.TOKEN }}', null],
      ['provider target authorization denial', '{{ secrets.PROVIDER }}', null],
      ['cancellation during resolution', '{{ secrets.TOKEN }}', null],
      ['profile change during resolution', '{{ secrets.TOKEN }}', null],
      ['redacted vault resolver error', '{{ secrets.TOKEN }}', null],
      ['redacted provider resolver error', '{{ secrets.PROVIDER }}', null],
    ] as const)('%s', async (scenario, text, expected) => {
      const controller = new AbortController();
      const vault = createMemoryVault();
      await vault.put('fixture', 'login', { password: SECRET_VALUE });
      const allowedTargets = {
        ios: [scenario.includes('authorization denial') ? 'com.unapproved.app' : APP_ID],
      };
      const beforeResolution = async (): Promise<void> => {
        if (scenario.includes('resolver error')) throw new Error(SECRET_VALUE);
        if (scenario === 'cancellation during resolution') controller.abort();
        if (scenario === 'profile change during resolution') await profile.select('other');
      };
      const profile = createProfileRuntime({
        profileName: 'fixture',
        readEnv: () => ({ NAME: 'Ada' }),
        readBinding: () => ({
          provider: 'fixture',
          organizationId: 'org',
          mailboxId: 'mailbox',
          credentialRef: 'credential',
          secrets: {
            PROVIDER: {
              credentialId: 'login',
              field: 'password',
              purposes: ['input'],
              allowedOrigins: [],
              allowedTargets,
            },
          },
        }),
        readSecrets: () => ({
          TOKEN: {
            vault: { namespace: 'fixture', key: 'login', field: 'password' },
            purposes: ['input'],
            allowedOrigins: [],
            allowedTargets,
          },
        }),
        readVault: async (namespace, key) => {
          await beforeResolution();
          return (await vault.get(namespace, key))?.value;
        },
      });
      await profile.attachProvider('fixture', async () => ({
        resolveSecret: async () => {
          await beforeResolution();
          return SECRET_VALUE;
        },
        dispose: () => undefined,
      }));
      try {
        const { ios, actions, written } = setup([SCREEN], true, kind, ARTIFACT_DIRECTORY, profile, controller.signal);
        const output = await ios.type!({ text }).then(
          () => 'applied',
          (error: unknown) => String(error),
        );
        expect(output).not.toContain(SECRET_VALUE);
        expect(actions).toHaveLength(expected === null ? 0 : 1);
        if (expected === null) {
          expect(output).toContain(
            scenario.includes('Liquid') ? 'Unsupported input template' : 'Profile template input failed',
          );
        } else {
          expect(output).toBe('applied');
          expect(actions[0]).toMatchObject({ kind: 'type', text: expected });
          if (expected === SECRET_VALUE) {
            await expect(ios.observe!()).rejects.toThrow('Capture suppressed');
            expect(written.size).toBe(0);
          }
        }
      } finally {
        await profile.dispose();
      }
    });
  });
  it('routes phone controls through the gated runner, never the simulator helper', async () => {
    const { ios, actions, runner } = setup([SCREEN], true, 'device');
    await ios.observe!();
    await ios.tap!({ label: 'search' });
    await ios.type!({ text: 'po' });
    await ios.swipe!({ direction: 'up' });
    await ios.pressButton!({ button: 'volumeUp' });
    await ios.waitFor!({ label: 'search' });
    await ios.settle!({ quietMs: 100 });
    expect(runner.get).toHaveBeenCalledWith(LEASE.udid, expect.any(AbortSignal));
    expect(actions.map((action) => action.kind)).toEqual(['tap', 'type', 'swipe', 'button']);
    await expect(setup([SCREEN], false, 'device').ios.observe!()).rejects.toThrow(/configured XCUITest/u);
  });

  it('observes with refs and filters by query', async () => {
    const { ios } = setup();
    const snap = (await ios.observe!()) as { elements: { ref: string; label: string }[]; snapshotId: string };
    expect(snap.elements.map((element) => element.label)).toEqual(['Buy now', 'Buy later', 'Search']);
    expect(snap.elements[0]!.ref).toMatch(/^0\.0#[0-9a-f]{4}$/u);
    const filtered = (await ios.observe!({ role: 'textfield' })) as { elements: unknown[] };
    expect(filtered.elements).toHaveLength(1);
  });

  it('passes limits to the helper and clips labels without breaking refs', async () => {
    const long = { ...SCREEN, elements: [{ ...SCREEN.elements[0]!, label: 'Buy now and save' }] };
    const { ios, helper, actions } = setup([long]);
    const snap = (await ios.observe!({ maxElements: 5, maxDepth: 3, maxScanned: 50, maxLabel: 3 })) as {
      elements: { ref: string; label: string }[];
    };
    expect(helper.observe).toHaveBeenCalledWith(
      LEASE.udid,
      { maxElements: 5, maxDepth: 3, maxScanned: 50 },
      expect.any(AbortSignal),
    );
    expect(snap.elements[0]!.label).not.toBe('Buy now and save');
    expect(await ios.tap!({ ref: snap.elements[0]!.ref })).toMatchObject({ label: 'Buy now and save' });
    expect(actions).toEqual([{ kind: 'tap', x: 50, y: 120 }]);
    await expect(ios.observe!({ maxElements: 0 })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
  });

  it('returns small screens inline and writes big or requested ones to a file', async () => {
    const { ios, written } = setup();
    expect(await ios.observe!()).toHaveProperty('elements');
    const saved = (await ios.observe!({ inlineMaxBytes: 0 })) as {
      savedPath: string;
      lineCount: number;
      bytes: number;
    };
    expect(saved).toMatchObject({
      savedPath: expect.stringMatching(/^\/a\/snapshots\/[0-9a-f-]{36}\.txt$/u),
      lineCount: 4,
    });
    const text = written.get(saved.savedPath)!;
    expect(text.split('\n').filter(Boolean)).toHaveLength(4);
    expect(text).toContain('Buy now');
    expect(saved.bytes).toBe(new TextEncoder().encode(text).length);
    expect(await ios.observe!({ output: 'file' })).toHaveProperty('savedPath');
    expect(await ios.observe!({ output: 'inline', inlineMaxBytes: 0 })).toHaveProperty('elements');
  });

  it('stays inline without an artifacts directory unless a file is demanded', async () => {
    const { ios } = setup([SCREEN], true, 'simulator', null);
    expect(await ios.observe!({ inlineMaxBytes: 0 })).toHaveProperty('elements');
    await expect(ios.observe!({ output: 'file' })).rejects.toThrow(/IOS_UNSUPPORTED_HOST/u);
  });

  it('taps by ref, by query with nth, and by point', async () => {
    const { ios, actions } = setup();
    const snap = (await ios.observe!()) as { elements: { ref: string }[] };
    expect(await ios.tap!({ ref: snap.elements[0]!.ref })).toMatchObject({ x: 50, y: 120, label: 'Buy now' });
    expect(await ios.tap!({ label: 'buy', nth: 1 })).toMatchObject({ y: 220, label: 'Buy later' });
    expect(await ios.tap!({ x: 5, y: 6 })).toEqual({ x: 5, y: 6 });
    expect(actions).toEqual([
      { kind: 'tap', x: 50, y: 120 },
      { kind: 'tap', x: 50, y: 220 },
      { kind: 'tap', x: 5, y: 6 },
    ]);
    await expect(ios.tap!({ label: 'buy' })).rejects.toThrow(/IOS_AMBIGUOUS/u);
    await expect(ios.tap!({})).rejects.toThrow(/needs a ref/u);
    await expect(ios.tap!({ x: 5 })).rejects.toThrow(/both x and y/u);
    await expect(ios.tap!({ ref: 'r', label: 'x' })).rejects.toThrow(/not several/u);
    await expect(ios.tap!({ nth: 1 })).rejects.toThrow(/nth picks among query matches/u);
  });

  it('types into a target, with submit', async () => {
    const { ios, actions } = setup();
    await ios.type!({ label: 'search', text: 'shoes', submit: true });
    expect(actions).toEqual([
      { kind: 'tap', x: 50, y: 320 },
      { kind: 'type', text: 'shoes\n' },
    ]);
    await ios.type!({ text: 'more' });
    expect(actions.at(-1)).toEqual({ kind: 'type', text: 'more' });
  });

  it('renders declared profile env without native secret capabilities', async () => {
    const selection = { env: { NAME: 'Po {{ secrets.NESTED }}' }, generation: 1, signal: new AbortController().signal };
    const profile = { readSelection: () => selection, resolveInputSecret: vi.fn() };
    const { ios, actions, helper, pool } = setup([SCREEN], true, 'simulator', ARTIFACT_DIRECTORY, profile);
    delete helper.inputTarget;
    delete pool.suppressSensitiveCapture;
    await ios.type!({ text: 'Hi {{ env.NAME }}', submit: true });
    expect(actions).toEqual([{ kind: 'type', text: 'Hi Po {{ secrets.NESTED }}\n' }]);
    expect(profile.resolveInputSecret).not.toHaveBeenCalled();
    await expect(ios.type!({ text: '{{ env.MISSING }}' })).rejects.toThrow('Profile template input failed');
  });

  it.each(['{{ env.MISSING }}', '{{ secrets.MISSING }}'])(
    'refuses missing input name %s without native dispatch',
    async (text) => {
      const profile: IosProfileRuntime = {
        readSelection: () => ({ env: {}, generation: 1, signal: new AbortController().signal }),
        resolveInputSecret: vi.fn(async () => {
          throw new Error('private-missing-alias-canary');
        }),
      };
      const { ios, actions } = setup([SCREEN], true, 'simulator', ARTIFACT_DIRECTORY, profile);
      await expect(ios.type!({ text })).rejects.toThrow('Profile template input failed');
      expect(actions).toEqual([]);
    },
  );

  it.each(['simulator', 'device'] as const)(
    'binds secret input to the trusted %s app and suppresses readers',
    async (kind) => {
      const selection = { env: {}, generation: 1, signal: new AbortController().signal };
      const profile = { readSelection: () => selection, resolveInputSecret: vi.fn(async () => 'synthetic-secret') };
      const { ios, actions, helper, pool, written } = setup([SCREEN], true, kind, ARTIFACT_DIRECTORY, profile);
      await ios.type!({ text: '{{ secrets.PASSWORD }}', submit: true });
      expect(profile.resolveInputSecret).toHaveBeenCalledExactlyOnceWith('PASSWORD', {
        surface: 'ios',
        target: APP_ID,
        signal: expect.any(AbortSignal),
      });
      expect(helper.inputTarget).toHaveBeenCalledTimes(2);
      expect(pool.suppressSensitiveCapture).toHaveBeenCalledExactlyOnceWith(LEASE.udid);
      expect(actions).toEqual([{ kind: 'type', text: 'synthetic-secret\n', expectedBundleId: APP_ID }]);
      for (const call of ['screenshot', 'startRecording', 'stopRecording', 'observe', 'logs']) {
        await expect(ios[call]!()).rejects.toThrow('Capture suppressed');
      }
      expect(written.size).toBe(0);
    },
  );

  it('refuses secrets when native target proof or capture fencing is unavailable', async () => {
    const profile = {
      readSelection: () => ({ generation: 1, signal: new AbortController().signal }),
      resolveInputSecret: vi.fn(async () => 'synthetic-secret'),
    };
    for (const missing of ['inputTarget', 'capture'] as const) {
      const { ios, helper, pool, actions } = setup([SCREEN], true, 'simulator', ARTIFACT_DIRECTORY, profile);
      if (missing === 'inputTarget') delete helper.inputTarget;
      else delete pool.suppressSensitiveCapture;
      await expect(ios.type!({ text: '{{ secrets.PASSWORD }}' })).rejects.toThrow('Profile template input failed');
      expect(actions).toEqual([]);
    }
    expect(profile.resolveInputSecret).not.toHaveBeenCalled();
    await expect(setup().ios.type!({ text: '{{ env.NAME }}' })).rejects.toThrow('Profile template input failed');
  });

  it('does not type late secrets when the app or profile changes during resolution', async () => {
    for (const change of ['app', 'generation', 'abort'] as const) {
      const controller = new AbortController();
      const selection = { generation: 1, signal: controller.signal };
      const profile = {
        readSelection: () => selection,
        resolveInputSecret: vi.fn(async () => {
          if (change === 'generation') selection.generation += 1;
          if (change === 'abort') controller.abort();
          return 'synthetic-secret';
        }),
      };
      const { ios, helper, actions } = setup([SCREEN], true, 'simulator', ARTIFACT_DIRECTORY, profile);
      if (change === 'app')
        vi.mocked(helper.inputTarget!)
          .mockResolvedValueOnce({ bundleId: APP_ID })
          .mockResolvedValueOnce({ bundleId: 'com.unapproved.app' });
      await expect(ios.type!({ text: '{{ secrets.PASSWORD }}' })).rejects.toThrow('Profile template input failed');
      expect(actions).toEqual([]);
    }
  });

  it('rejects malformed templates before any device input and hides native/provider failure text', async () => {
    const profile = {
      readSelection: () => ({ generation: 1, signal: new AbortController().signal }),
      resolveInputSecret: vi.fn(async () => {
        throw new Error('synthetic-secret provider response');
      }),
    };
    const { ios, actions, helper } = setup([SCREEN], true, 'simulator', ARTIFACT_DIRECTORY, profile);
    await expect(ios.type!({ label: 'search', text: '{{ secrets.PASSWORD | upcase }}' })).rejects.toThrow();
    expect(helper.observe).not.toHaveBeenCalled();
    expect(actions).toEqual([]);
    try {
      await ios.type!({ text: '{{ secrets.PASSWORD }}' });
    } catch (error) {
      expect(String(error)).not.toContain('synthetic-secret');
      expect(String(error)).toContain('Profile template input failed');
    }
    expect(actions).toEqual([]);
  });

  it('swipes between points, across the screen, or within an element', async () => {
    const { ios, actions } = setup();
    await ios.swipe!({ from: { x: 1, y: 2 }, to: { x: 3, y: 4 } });
    await ios.swipe!({ direction: 'up' });
    await ios.swipe!({ direction: 'left', label: 'search', durationMs: 500 });
    expect(actions).toEqual([
      { kind: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, durationMs: 300 },
      { kind: 'swipe', from: { x: 200, y: 640 }, to: { x: 200, y: 160 }, durationMs: 300 },
      { kind: 'swipe', from: { x: 80, y: 320 }, to: { x: 20, y: 320 }, durationMs: 500 },
    ]);
    await expect(ios.swipe!({ from: { x: 1, y: 2 } })).rejects.toThrow(/from and to together/u);
    await expect(ios.swipe!({})).rejects.toThrow(/or a direction/u);
  });

  it('presses hardware buttons and rejects unknown ones', async () => {
    const { ios, actions } = setup();
    await ios.pressButton!({ button: 'home' });
    expect(actions).toEqual([{ kind: 'button', button: 'home' }]);
    await expect(ios.pressButton!({ button: 'power' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
  });

  it('waits for an element to appear or go', async () => {
    const empty = { ...SCREEN, elements: [] };
    const appearing = setup([empty, empty, SCREEN]);
    const found = (await appearing.ios.waitFor!({ label: 'search', timeoutMs: 5000 })) as {
      element: { label: string };
    };
    expect(found.element.label).toBe('Search');
    const leaving = setup([SCREEN, empty]);
    expect(await leaving.ios.waitFor!({ id: 'buy', gone: true, timeoutMs: 5000 })).toMatchObject({
      waitedMs: expect.any(Number),
    });
    await expect(setup([empty]).ios.waitFor!({ label: 'x', timeoutMs: 0 })).rejects.toThrow(
      /IOS_NO_MATCH: Not on screen after 0ms/u,
    );
    await expect(setup().ios.waitFor!({})).rejects.toThrow(/needs a label, role or id/u);
  });

  it('settles once the screen stops changing, or reports it never did', async () => {
    const moving = { ...SCREEN, elements: [{ ...SCREEN.elements[0]!, frame: frame(101) }] };
    const settling = setup([moving, SCREEN]);
    expect(await settling.ios.settle!({ quietMs: 100, timeoutMs: 5000 })).toMatchObject({ settled: true });
    const restless = setup([SCREEN, moving, SCREEN, moving, SCREEN, moving]);
    expect(await restless.ios.settle!({ quietMs: 5000, timeoutMs: 300 })).toMatchObject({ settled: false });
  });

  it('says plainly when the server runs no helper', async () => {
    await expect(setup([SCREEN], false).ios.observe!()).rejects.toThrow(/IOS_HELPER_UNAVAILABLE/u);
  });
});
