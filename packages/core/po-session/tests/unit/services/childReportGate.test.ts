import type { PoChildReportEpisode, PoChildReportService } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { CHILD_REPORT_MAX_STEERS, createChildReportGate } from '../../../src/services/childReportGate';

function setup(lastMessage: Record<string, unknown> = { role: 'assistant', content: 'Stuck on auth.' }) {
  let episode: PoChildReportEpisode | undefined;
  const reports: Parameters<PoChildReportService['reportFromChild']>[0][] = [];
  const ledger = {
    openEpisode: vi.fn(async () => (episode = { episode: 1, state: 'open', steers: 0 })),
    currentEpisode: vi.fn(async () => episode),
    recordSteer: vi.fn(async () => {
      episode = { ...episode!, steers: episode!.steers + 1 };
      return episode.steers;
    }),
    reportFromChild: vi.fn(async (input: Parameters<PoChildReportService['reportFromChild']>[0]) => {
      reports.push(input);
      episode = { ...episode!, state: 'reported' };
      return { duplicate: false };
    }),
  } as unknown as PoChildReportService;
  const admitMessage = vi.fn(async (..._args: unknown[]) => undefined);
  const session = {
    activity: async () => ({ isIdle: true, hasPendingMessages: false }),
    async *entriesNewestFirst() {
      yield { message: lastMessage };
    },
    admitMessage,
  };
  const gate = createChildReportGate({
    formatSteerText: (parentSessionId) => `Report to ${parentSessionId}`,
    sessionId: 'child',
    parentSessionId: 'parent',
    ledger,
    session: () => session,
    otherWorkPending: () => false,
    canSteer: () => true,
    onHoldChange: () => undefined,
    onError: (error) => {
      throw error instanceof Error ? error : new Error('Child report gate failed.', { cause: error });
    },
    delayMs: 0,
  });
  return { gate, admitMessage, reports, ledger, session };
}

describe('child report gate', () => {
  it('retires a blocked check before a new generation can steer', async () => {
    const { gate, session, admitMessage, ledger } = setup();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const activity = vi.spyOn(session, 'activity').mockImplementationOnce(async () => {
      enter();
      await finish;
      return { isIdle: true, hasPendingMessages: false };
    });
    await gate.settled({});
    await entered;
    await gate.settled({});
    const closing = gate.close();
    expect(gate.close()).toBe(closing);
    const drained = vi.fn();
    void closing.then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    release();
    await closing;
    expect(activity).toHaveBeenCalledOnce();
    expect(ledger.recordSteer).not.toHaveBeenCalled();
    expect(admitMessage).not.toHaveBeenCalled();
  });
  it('holds an open episode, steers twice, then files the fallback', async () => {
    const { gate, admitMessage, reports } = setup();
    await gate.settled({});
    expect(gate.holding).toBe(true);
    for (let steer = 1; steer <= CHILD_REPORT_MAX_STEERS; steer += 1) {
      await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledTimes(steer));
      expect(admitMessage.mock.calls[steer - 1]?.[4]).toEqual({ peerQueued: true });
      expect(admitMessage.mock.calls[steer - 1]).toContain(`child-report-steer:child:1:${steer}`);
      await gate.settled({});
    }
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toMatchObject({
      expectedEpisode: 1,
      outcome: 'interrupted',
      text: 'Stuck on auth.',
      fallback: { errorClass: 'steer_cap' },
    });
    expect(gate.holding).toBe(false);
    await gate.close();
  });

  it('reports a model error without steering, and leaves an aborted run alone', async () => {
    const aborted = setup();
    await aborted.gate.settled({ aborted: true });
    expect(aborted.ledger.openEpisode).not.toHaveBeenCalled();

    const { gate, admitMessage, reports } = setup({
      role: 'assistant',
      stopReason: 'error',
      errorMessage: 'rate\nlimited',
    });
    await gate.settled({});
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(reports[0]).toMatchObject({
      expectedEpisode: 1,
      outcome: 'failed',
      fallback: { errorClass: 'model_error', error: 'rate limited' },
    });
    expect(admitMessage).not.toHaveBeenCalled();
    await gate.close();
  });
});
