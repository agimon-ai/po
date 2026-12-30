import { gateApproval, type PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import {
  PO_EXTENSIONS_STATE,
  sessionExtensionReceipt,
  type PoExpectedServiceProvidersResult,
  type PoHeadlessSelection,
  type PoHeadlessSelectionChange,
  type PoSessionExtension,
} from '@agimon-ai/po-core/headless';
import type { LintCurrentVerdict } from '@agimon-ai/po-core/lintVerdict';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Context, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import resource from '../../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-extensions.server';
import { createExtensionNamespace } from '../../../src/services/extensionNamespace';

type Bound = {
  list(): Promise<{ layer: string; active: boolean; approvable: boolean; unavailableReason?: string }[]>;
  enable(input: unknown): Promise<{ layer: string; active: boolean }>;
  disable(input: unknown): Promise<{ layer: string; active: boolean }>;
};

function harness(
  offers: PoSessionExtension[],
  options: {
    inspectSessionExtension?: (layer: string) => Promise<PoSessionExtension | undefined>;
    expectedServiceProviders?: ((contractName: string) => PoExpectedServiceProvidersResult) | null;
    lintVerdict?: () =>
      | {
          currentVerdict: (
            packageName: string,
            contentRevision: string,
            sourceStamp?: string,
          ) => LintCurrentVerdict | undefined;
        }
      | undefined;
  } = {},
) {
  let selection: PoHeadlessSelection = { preset: 'default', activeLayers: [], domains: [] };
  const extensions = { current: offers };
  const changeSelection = vi.fn(async (change: PoHeadlessSelectionChange) => {
    if (change.axis !== 'state') return;
    const state = { ...selection.state, [change.key]: change.values };
    // As the host does: an extra layer is one whose saved receipt matches the current build.
    const current = new Set(extensions.current.map(sessionExtensionReceipt));
    const extraLayers = extensions.current
      .filter((offer) => (state[PO_EXTENSIONS_STATE] ?? []).includes(sessionExtensionReceipt(offer)))
      .filter((offer) => current.has(sessionExtensionReceipt(offer)))
      .map((offer) => offer.layer);
    selection = { ...selection, state, extraLayers };
  });
  const expectedServiceProviders =
    options.expectedServiceProviders === null
      ? undefined
      : (options.expectedServiceProviders ?? (() => ({ status: 'known' as const, providers: [] })));
  const namespace = createExtensionNamespace({
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 's1',
    agent: {
      get context() {
        return { selection } as never;
      },
      changeSelection,
      sessionExtensions: () => extensions.current,
      ...(options.inspectSessionExtension ? { inspectSessionExtension: options.inspectSessionExtension } : {}),
      ...(expectedServiceProviders ? { expectedServiceProviders } : {}),
    },
    ...(options.lintVerdict ? { lintVerdict: options.lintVerdict as never } : {}),
  });
  const bind = (caller: 'main' | 'child' = 'main', signal = new AbortController().signal) =>
    namespace.bind({
      sessionId: 's1',
      caller,
      signal,
      onDispose: () => undefined,
    } as unknown as PoCodemodeRun) as Bound;
  return { namespace, bind, changeSelection, extensions, selection: () => selection };
}

const review: PoSessionExtension = {
  layer: 'review',
  packages: [{ packageName: '@acme/review', contentRevision: 'rev-1' }],
};

describe('extensions namespace', () => {
  it('interrupts pending inspection without applying a late receipt', async () => {
    let finish!: (value: PoSessionExtension) => void;
    const pending = new Promise<PoSessionExtension>((resolve) => {
      finish = resolve;
    });
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const { bind, changeSelection } = harness([review], {
      inspectSessionExtension: () => {
        start();
        return pending;
      },
      lintVerdict: () => ({ currentVerdict: () => undefined }),
    });
    const controller = new AbortController();
    const result = bind('main', controller.signal).enable({
      layer: 'review',
      receipt: sessionExtensionReceipt(review),
    });
    await started;
    controller.abort(new Error('cancelled'));
    await expect(result).rejects.toThrow('cancelled');
    finish(review);
    await pending;
    expect(changeSelection).not.toHaveBeenCalled();
  });

  it('pins the approved build and loads only that build', async () => {
    const { namespace, bind, changeSelection, extensions } = harness([review]);
    const policy = namespace.approval!.enable!;
    expect(await policy.applies?.({ layer: 'review' })).toBe(true);
    const [pinned] = await policy.resolve!([{ layer: 'review' }]);
    expect(pinned).toEqual({
      layer: 'review',
      receipt: sessionExtensionReceipt(review),
      lintEvidence: { required: false, packages: [] },
    });
    const description = await policy.describe(pinned);
    expect(description.details?.map(({ label }) => label)).toEqual(['Layer', 'Packages', 'Builds', 'Lint']);
    expect(description.details?.find(({ label }) => label === 'Lint')?.value).toBe(
      'not checked (code lint is not loaded)',
    );

    // A call that never went through approval carries no receipt and changes nothing.
    await expect(bind().enable({ layer: 'review' })).rejects.toThrow('never approved');
    expect(changeSelection).not.toHaveBeenCalled();

    expect(await bind().enable(pinned)).toEqual({ layer: 'review', active: true });
    expect(await policy.applies?.({ layer: 'review' })).toBe(false);

    // A rebuild before replay invalidates the approval.
    await bind().disable({ layer: 'review' });
    extensions.current = [{ ...review, packages: [{ packageName: '@acme/review', contentRevision: 'rev-2' }] }];
    await expect(bind().enable(pinned)).rejects.toThrow('changed since it was approved');
  });

  it('waits on the real approval gate and replays only the pinned request', async () => {
    const { namespace, bind, changeSelection } = harness([review]);
    const gate = (submit: PoApprovalService['submit'], caller: 'main' | 'child' = 'main') =>
      gateApproval({
        policy: namespace.approval!.enable!,
        input: { layer: 'review' },
        arguments: { layer: 'review' },
        sessionId: 's1',
        toolCallId: 'call',
        caller,
        operation: { kind: 'codemode', name: 'extensions.enable' },
        service: { submit, registerExecutor: () => () => undefined },
      });
    expect(await gate(vi.fn(), 'child')).toMatchObject({ ok: false, reason: expect.stringContaining('subagent') });

    const denied = await gate(async () => Promise.reject(new Error('Denied by the person')));
    expect(denied).toMatchObject({ ok: false, reason: expect.stringContaining('Denied by the person') });
    expect(changeSelection).not.toHaveBeenCalled();

    const submit = vi.fn<PoApprovalService['submit']>(async () => ({ id: 'a1' }));
    expect(await gate(submit)).toMatchObject({ ok: false, pending: true, approvalId: 'a1' });
    expect(changeSelection).not.toHaveBeenCalled();
    // What an approval replays is the saved, pinned input, not the agent's original call.
    const [{ input: saved }] = submit.mock.calls[0]!;
    expect(saved).toEqual({
      layer: 'review',
      receipt: sessionExtensionReceipt(review),
      lintEvidence: { required: false, packages: [] },
    });
    expect(await bind().enable(saved)).toEqual({ layer: 'review', active: true });
    // Replaying the same approval again is a no-op, not a second change.
    expect(await bind().enable(saved)).toEqual({ layer: 'review', active: true });
    expect(changeSelection).toHaveBeenCalledTimes(1);
  });
  it('refuses unmeasured builds, children and unknown layers', async () => {
    const { namespace, bind } = harness([
      { layer: 'raw', packages: [{ packageName: '@acme/raw', contentRevision: null }] },
    ]);
    expect(await bind().list()).toEqual([
      {
        layer: 'raw',
        packages: ['@acme/raw'],
        active: false,
        approvable: false,
        unavailableReason: expect.stringContaining('@acme/raw'),
      },
    ]);
    const [offer] = await bind().list();
    expect(offer?.unavailableReason).toContain("modes.enable({ id: 'help', reason })");
    expect(offer?.unavailableReason).toContain('selfImprove.propose');
    await expect(namespace.approval!.enable!.resolve!([{ layer: 'raw' }])).rejects.toThrow('could not measure');
    await expect(namespace.approval!.enable!.resolve!([{ layer: 'nope' }])).rejects.toThrow('No layer named nope');
    await expect(bind('child').enable({ layer: 'raw' })).rejects.toThrow('Only the main agent');
  });

  it('disable drops only that layer and needs no approval', async () => {
    const other: PoSessionExtension = {
      layer: 'docs',
      packages: [{ packageName: '@acme/docs', contentRevision: 'd1' }],
    };
    const { bind, selection } = harness([review, other]);
    await bind().enable({ layer: 'review', receipt: sessionExtensionReceipt(review) });
    await bind().enable({ layer: 'docs', receipt: sessionExtensionReceipt(other) });
    expect(await bind().disable({ layer: 'review' })).toEqual({ layer: 'review', active: false });
    expect(selection().state?.[PO_EXTENSIONS_STATE]).toEqual([sessionExtensionReceipt(other)]);
  });

  it('shows verified lint evidence on the approval card and rejects missing or changed evidence', async () => {
    const localOffer: PoSessionExtension = {
      layer: 'local',
      packages: [
        {
          packageName: '@acme/local',
          contentRevision: '3f2a9c1e0b7d9999',
          source: { kind: 'local', root: '/tmp/local', buildCurrent: true, sourceStamp: 'stamp-1' },
        },
        {
          packageName: '@acme/registry',
          contentRevision: 'aa11bb22cc33dd44',
          source: { kind: 'registry' },
        },
      ],
    };
    let verdict: { rulesHash: string; sourceStamp: string; files: number; checkedAt: string } | undefined = {
      rulesHash: 'abcdef1234567890',
      sourceStamp: 'stamp-1',
      files: 14,
      checkedAt: '2026-12-04T10:42:00.000Z',
    };
    const { namespace, bind, extensions } = harness([localOffer], {
      inspectSessionExtension: async (layer) => extensions.current.find((item) => item.layer === layer),
      lintVerdict: () => ({
        currentVerdict: (name, revision, stamp) =>
          name === '@acme/local' &&
          revision === extensions.current[0]?.packages[0]?.contentRevision &&
          stamp === verdict?.sourceStamp
            ? verdict
            : undefined,
      }),
    });
    const policy = namespace.approval!.enable!;
    const [pinned] = await policy.resolve!([{ layer: 'local' }]);
    const card = await policy.describe(pinned);
    expect(card.details?.find(({ label }) => label === 'Lint')?.value).toBe(
      '@acme/local: clean, 14 files, rules abcdef123456, build 3f2a9c1e0b7d, 2026-12-04T10:42:00.000Z',
    );

    // Rules hash change between resolve and replay fails closed even on identical build bytes.
    verdict = { ...verdict!, rulesHash: 'bbbbbbbbbbbbbbbb' };
    await expect(bind().enable(pinned)).rejects.toThrow('Lint evidence for local changed since it was approved');
    verdict = { ...verdict!, rulesHash: 'abcdef1234567890' };

    // Missing verdict fails closed before raising the card.
    verdict = undefined;
    await expect(policy.describe(pinned)).rejects.toThrow('Lint evidence for @acme/local changed');

    // A rebuild while pending invalidates the old pinned request and a fresh card shows the new evidence.
    extensions.current = [
      {
        layer: 'local',
        packages: [
          {
            packageName: '@acme/local',
            contentRevision: '9999888877776666',
            source: { kind: 'local', root: '/tmp/local', buildCurrent: true, sourceStamp: 'stamp-2' },
          },
          localOffer.packages[1]!,
        ],
      },
    ];
    verdict = {
      rulesHash: 'fedcba6543210000',
      sourceStamp: 'stamp-2',
      files: 15,
      checkedAt: '2026-12-04T10:45:00.000Z',
    };
    await expect(policy.describe(pinned)).rejects.toThrow('changed before approval');
    const [rebuilt] = await policy.resolve!([{ layer: 'local' }]);
    const rebuiltCard = await policy.describe(rebuilt);
    expect(rebuiltCard.details?.find(({ label }) => label === 'Lint')?.value).toContain('build 999988887777');
    expect(rebuiltCard.details?.find(({ label }) => label === 'Lint')?.value).toContain('rules fedcba654321');
  });

  it('fails closed when po/lint-verdict is expected, unknown, downgraded, or missing on legacy receipt', async () => {
    // 1. Host method missing -> fail closed
    const missingHost = harness([review], { expectedServiceProviders: null });
    await expect(missingHost.namespace.approval!.enable!.resolve!([{ layer: 'review' }])).rejects.toThrow(
      'did not report expected providers',
    );

    // 2. Host reports unknown (missing dist / unsynced) -> fail closed
    const unknownHost = harness([review], {
      expectedServiceProviders: () => ({
        status: 'unknown',
        reason: 'missing dist',
        unresolved: ['@agimon-ai/po-lint'],
      }),
    });
    await expect(unknownHost.namespace.approval!.enable!.resolve!([{ layer: 'review' }])).rejects.toThrow(
      '@agimon-ai/po-lint',
    );

    // 3. Host reports known provider selected, but service unmounted -> fail closed
    const unmounted = harness([review], {
      expectedServiceProviders: () => ({ status: 'known', providers: ['@agimon-ai/po-lint'] }),
    });
    await expect(unmounted.namespace.approval!.enable!.resolve!([{ layer: 'review' }])).rejects.toThrow(
      'po/lint-verdict is not mounted',
    );

    // 4. Downgrade: mounted at resolve, unmounted at replay -> fail closed
    const localOffer: PoSessionExtension = {
      layer: 'local',
      packages: [
        {
          packageName: '@acme/local',
          contentRevision: 'rev-1',
          source: { kind: 'local', root: '/tmp/local', buildCurrent: true, sourceStamp: 'stamp-1' },
        },
      ],
    };
    let mounted = true;
    const downgrade = harness([localOffer], {
      inspectSessionExtension: async () => localOffer,
      lintVerdict: () =>
        mounted
          ? {
              currentVerdict: () => ({
                rulesHash: 'aaaa1111bbbb2222',
                sourceStamp: 'stamp-1',
                files: 3,
                checkedAt: '2026-12-06T00:00:00.000Z',
              }),
            }
          : undefined,
    });
    const [pinned] = await downgrade.namespace.approval!.enable!.resolve!([{ layer: 'local' }]);
    // Legacy receipt lacking lintEvidence when provider IS mounted -> refused
    await expect(
      downgrade.bind().enable({ layer: 'local', receipt: sessionExtensionReceipt(localOffer) }),
    ).rejects.toThrow('legacy approval did not record lint evidence');
    // Unmounting provider before replay -> refused (downgrade)
    mounted = false;
    await expect(downgrade.bind().enable(pinned)).rejects.toThrow('changed since it was approved');

    // 5. Registry-only packages with verdict provider mounted -> explicit registry summary
    const registryOffer: PoSessionExtension = {
      layer: 'reg',
      packages: [{ packageName: '@acme/reg', contentRevision: 'r1', source: { kind: 'registry' } }],
    };
    const registryOnly = harness([registryOffer], {
      inspectSessionExtension: async () => registryOffer,
      lintVerdict: () => ({ currentVerdict: () => undefined }),
    });
    const [regPinned] = await registryOnly.namespace.approval!.enable!.resolve!([{ layer: 'reg' }]);
    const regCard = await registryOnly.namespace.approval!.enable!.describe(regPinned);
    expect(regCard.details?.find(({ label }) => label === 'Lint')?.value).toBe('not checked (registry packages only)');
  });

  it('ships a pinned code-mode guide', async () => {
    const guide = await Effect.runPromise(
      buildContribution(resource, Context.make(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource)),
    );
    expect(guide).toMatchObject({ name: 'codemode-how-to-extensions', pinned: true, kind: 'skill' });
    expect(await guide.read()).toContain('extensions.enable');
  });
});

describe('extensions namespace access', () => {
  it('declares member effects', () => {
    const access = harness([]).namespace.access;
    expect(access?.effect).toBe('session');
    expect(access?.members?.list?.effect).toBe('read');
  });
});
