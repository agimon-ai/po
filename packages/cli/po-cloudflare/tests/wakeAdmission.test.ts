import { describe, expect, it, vi } from 'vitest';

import {
  createWakeAdmission,
  type WakeAdmissionMessage,
  type WakeAdmissionRuntime,
  type WakeAdmissionStarter,
} from '../src/composition/wakeAdmission';

function makeAdmission(params: {
  readExecutionState?: Parameters<typeof createWakeAdmission>[0]['readExecutionState'];
  recordedStarter: WakeAdmissionStarter | undefined;
  currentStarter: () => Promise<WakeAdmissionStarter | undefined>;
  onSubmitVerify?: (verify: () => Promise<void>) => Promise<void>;
}) {
  let refused = false;
  const captured: {
    message?: WakeAdmissionMessage;
    actor?: { kind: 'member'; issuer: string; subject: string };
    requestId?: string;
  } = {};
  const submitWorkflowPrompt = vi.fn<WakeAdmissionRuntime['submitWorkflowPrompt']>(
    async (message, actor, requestId, verify) => {
      captured.message = message;
      captured.actor = actor;
      captured.requestId = requestId;
      if (params.onSubmitVerify) {
        await params.onSubmitVerify(verify);
      } else {
        await verify();
      }
      return { settled: Promise.resolve() };
    },
  );
  const currentStarter = vi.fn(params.currentStarter);
  const assertAuthorized = vi.fn(async () => undefined);
  const onRefused = vi.fn(async () => {
    refused = true;
  });
  const runtime: WakeAdmissionRuntime = { submitWorkflowPrompt };
  const admission = createWakeAdmission({
    readExecutionState:
      params.readExecutionState ??
      (async () => ({ isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 })),
    recordedStarter: params.recordedStarter,
    currentStarter,
    getRuntime: () => runtime,
    assertAuthorized,
    isRefused: () => refused,
    onRefused,
    setRefusalNotice: () => () => undefined,
    now: () => 1_700_000_000_000,
  });
  return { admission, submitWorkflowPrompt, currentStarter, assertAuthorized, onRefused, captured };
}

const sampleMessage = {
  type: 'po-wake-nudge',
  text: 'Check pending work.',
  display: true,
};

describe('createWakeAdmission starter identity matching', () => {
  it('admits when recorded and current starters have matching non-empty issuer and subject', async () => {
    const starter = { issuer: 'https://issuer-a.test', subject: 'user-1' };
    const { admission, submitWorkflowPrompt, captured } = makeAdmission({
      recordedStarter: starter,
      currentStarter: async () => ({ issuer: 'https://issuer-a.test', subject: 'user-1' }),
    });
    const verifyFresh = vi.fn(async () => true);

    const admitted = await admission.submit(sampleMessage, 'req-match', verifyFresh);

    expect(admitted).toMatchObject({ settled: expect.any(Promise) });
    expect(submitWorkflowPrompt).toHaveBeenCalledTimes(1);
    expect(verifyFresh).toHaveBeenCalledTimes(2);
    expect(captured.actor).toEqual({
      kind: 'member',
      issuer: 'https://issuer-a.test',
      subject: 'user-1',
    });
  });

  it('rejects a cross-issuer collision with the same subject before submit', async () => {
    const { admission, submitWorkflowPrompt } = makeAdmission({
      recordedStarter: { issuer: 'https://issuer-a.test', subject: 'shared-subject' },
      currentStarter: async () => ({ issuer: 'https://issuer-b.test', subject: 'shared-subject' }),
    });
    const verifyFresh = vi.fn(async () => true);

    const admitted = await admission.submit(sampleMessage, 'req-cross-issuer', verifyFresh);

    expect(admitted).toBe(false);
    expect(submitWorkflowPrompt).not.toHaveBeenCalled();
    expect(verifyFresh).not.toHaveBeenCalled();
  });

  it('rejects a cross-issuer takeover occurring before verify inside submitWorkflowPrompt', async () => {
    let current: WakeAdmissionStarter = { issuer: 'https://issuer-a.test', subject: 'shared-subject' };
    const { admission, submitWorkflowPrompt } = makeAdmission({
      recordedStarter: { issuer: 'https://issuer-a.test', subject: 'shared-subject' },
      currentStarter: async () => current,
      onSubmitVerify: async (verify) => {
        current = { issuer: 'https://issuer-b.test', subject: 'shared-subject' };
        await verify();
      },
    });
    const verifyFresh = vi.fn(async () => true);

    await expect(admission.submit(sampleMessage, 'req-cross-issuer-mid', verifyFresh)).rejects.toThrow(
      'Assistant wake authority is unavailable.',
    );
    expect(submitWorkflowPrompt).toHaveBeenCalledTimes(1);
    expect(verifyFresh).toHaveBeenCalledTimes(1);
  });

  it('rejects a takeover with the same issuer and a different subject', async () => {
    const { admission, submitWorkflowPrompt } = makeAdmission({
      recordedStarter: { issuer: 'https://issuer-a.test', subject: 'user-1' },
      currentStarter: async () => ({ issuer: 'https://issuer-a.test', subject: 'user-2' }),
    });
    const verifyFresh = vi.fn(async () => true);

    const admitted = await admission.submit(sampleMessage, 'req-diff-subject', verifyFresh);

    expect(admitted).toBe(false);
    expect(submitWorkflowPrompt).not.toHaveBeenCalled();
    expect(verifyFresh).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'undefined recordedStarter', recordedStarter: undefined },
    { label: 'empty issuer', recordedStarter: { issuer: '', subject: 'user-1' } },
    { label: 'whitespace issuer', recordedStarter: { issuer: '   ', subject: 'user-1' } },
    { label: 'empty subject', recordedStarter: { issuer: 'https://issuer-a.test', subject: '' } },
    { label: 'whitespace subject', recordedStarter: { issuer: 'https://issuer-a.test', subject: '  \t ' } },
  ])('fails closed when recorded starter has missing identity ($label)', async ({ recordedStarter }) => {
    const { admission, submitWorkflowPrompt, currentStarter } = makeAdmission({
      recordedStarter,
      currentStarter: async () => ({ issuer: 'https://issuer-a.test', subject: 'user-1' }),
    });
    const verifyFresh = vi.fn(async () => true);

    const admitted = await admission.submit(sampleMessage, 'req-missing-recorded', verifyFresh);

    expect(admitted).toBe(false);
    expect(currentStarter).not.toHaveBeenCalled();
    expect(submitWorkflowPrompt).not.toHaveBeenCalled();
    expect(verifyFresh).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'undefined currentStarter', current: undefined },
    { label: 'empty issuer', current: { issuer: '', subject: 'user-1' } },
    { label: 'whitespace issuer', current: { issuer: '   ', subject: 'user-1' } },
    { label: 'empty subject', current: { issuer: 'https://issuer-a.test', subject: '' } },
    { label: 'whitespace subject', current: { issuer: 'https://issuer-a.test', subject: '  \t ' } },
    { label: 'issuer with trailing whitespace', current: { issuer: 'https://issuer-a.test ', subject: 'user-1' } },
    { label: 'subject with trailing whitespace', current: { issuer: 'https://issuer-a.test', subject: 'user-1 ' } },
  ])('fails closed when current starter has missing or mismatched identity ($label)', async ({ current }) => {
    const { admission, submitWorkflowPrompt, currentStarter } = makeAdmission({
      recordedStarter: { issuer: 'https://issuer-a.test', subject: 'user-1' },
      currentStarter: async () => current,
    });
    const verifyFresh = vi.fn(async () => true);

    const admitted = await admission.submit(sampleMessage, 'req-missing-current', verifyFresh);

    expect(admitted).toBe(false);
    expect(currentStarter).toHaveBeenCalledTimes(1);
    expect(submitWorkflowPrompt).not.toHaveBeenCalled();
    expect(verifyFresh).not.toHaveBeenCalled();
  });
});

describe('Cloud wake placement', () => {
  const starter = { issuer: 'issuer', subject: 'member' };
  const idle = { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 };
  it.each([
    [{ ...idle, awaitingInput: true }, 'host_unattested'],
    [{ ...idle, pendingApprovalCount: 1 }, 'host_unattested'],
    [{ isIdle: true, hasPendingMessages: false }, 'unscoped_wait'],
    [{ ...idle, hasPendingMessages: true }, 'session_busy'],
  ] as const)('refuses %o before entering runtime', async (state, reason) => {
    const f = makeAdmission({
      recordedStarter: starter,
      currentStarter: async () => starter,
      readExecutionState: async () => state,
    });
    await expect(f.admission.submit(sampleMessage, 'blocked')).rejects.toThrow(reason);
    expect(f.submitWorkflowPrompt).not.toHaveBeenCalled();
    expect(f.onRefused).not.toHaveBeenCalled();
  });
  it('preserves a wait arriving between preflight and runtime placement', async () => {
    const readExecutionState = vi.fn(async () => ({ ...idle, awaitingInput: true })).mockResolvedValueOnce(idle);
    const f = makeAdmission({ recordedStarter: starter, currentStarter: async () => starter, readExecutionState });
    await expect(f.admission.submit(sampleMessage, 'drift')).rejects.toThrow('host_unattested');
    expect(readExecutionState).toHaveBeenCalledTimes(2);
  });
});
