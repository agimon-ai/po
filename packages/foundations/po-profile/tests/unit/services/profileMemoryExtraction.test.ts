import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '@agimon-ai/po-core/profileIdentity';
import { describe, expect, it, vi } from 'vitest';

import { createProfileMemoryExtraction } from '../../../src/services/profileMemoryExtraction';
import { fixture } from './profileMemoryTestSupport';

const message = (id: string, role: string, text: string) => ({ id, type: 'message', message: { role, content: text } });
const marker = (id: string, profile: string) => ({
  id,
  type: 'custom',
  customType: PO_PROFILE_IDENTITY_ENTRY_TYPE,
  data: { profile },
});
type Entry = ReturnType<typeof message> | ReturnType<typeof marker>;

async function setup(options: { automatic?: boolean; reply?: string } = {}) {
  let clock = 1000;
  const { store } = await fixture(':memory:', () => clock);
  let history: Entry[] = [message('1', 'user', 'old')];
  let selectionAbort = new AbortController();
  let selection: { profileName?: string; generation: number } = { profileName: 'Work', generation: 1 };
  const complete = vi.fn(async () => options.reply ?? '{"title":"Tone","body":"likes terse replies"}');
  let walks = 0;
  const execution = {
    sessionId: 's1',
    model: { provider: 'p', id: 'm' },
    textCompletion: { available: () => true, complete },
    session: {
      async *entriesNewestFirst(query: { type?: string; customType?: string } = {}) {
        walks += 1;
        for (const entry of [...history].reverse()) {
          if (query.type && entry.type !== query.type) continue;
          if (query.customType && (entry as { customType?: string }).customType !== query.customType) continue;
          yield entry;
        }
      },
    },
  } as unknown as PoHeadlessExecutionContext;
  const errors: unknown[] = [];
  const extraction = createProfileMemoryExtraction({
    store,
    runtime: { readSelection: () => ({ ...selection, signal: selectionAbort.signal }) },
    automatic: () => options.automatic ?? true,
    now: () => clock,
    onError: (error) => errors.push(error),
  });
  // settle() never awaits; give the background promise time to drain.
  const settle = async () => {
    extraction.settle(execution);
    await vi.waitFor(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  return {
    store,
    complete,
    errors,
    settle,
    extraction,
    push: (...entries: Entry[]) => (history = [...history, ...entries]),
    select: (next: typeof selection) => {
      selectionAbort.abort();
      selectionAbort = new AbortController();
      selection = next;
    },
    tick: (ms: number) => (clock += ms),
    walks: () => walks,
  };
}

describe('profileMemoryExtraction', () => {
  it('never extracts private messages or protected quotes, even on a mixed history walk', async () => {
    const t = await setup();
    await t.settle();
    t.tick(10 * 60 * 1000);
    const note = { ...message('2', 'user', 'PRIVATE_SENTINEL'), destination: 'people_only' };
    const reply = message('3', 'user', 'QUOTE_SENTINEL');
    const quoted = { ...reply, message: { ...reply.message, quotes: [{ sourceJournal: 'people_only' }] } };
    t.push(note, quoted);
    await t.settle();
    expect(t.complete).not.toHaveBeenCalled();
    expect((await t.store.readSource('Work', 's1'))?.cursor).toBe('1');
    t.push(message('4', 'user', 'public'));
    await t.settle();
    expect(t.errors).toEqual([]);
    expect(t.complete).toHaveBeenCalledWith('p/m', expect.objectContaining({ input: 'User: public' }));
    expect(JSON.stringify(t.complete.mock.calls)).not.toContain('SENTINEL');
  });

  it('first sight sets the cursor and extracts nothing', async () => {
    // Arrange
    const t = await setup();

    // Act
    await t.settle();

    // Assert
    expect(t.complete).not.toHaveBeenCalled();
    expect((await t.store.readSource('Work', 's1'))?.cursor).toBe('1');
  });

  it('extracts new turns once, then honours the cooldown', async () => {
    // Arrange
    const t = await setup();
    await t.settle();
    t.settle = t.settle.bind(t);
    t.push(message('2', 'user', 'I like terse replies'), message('3', 'assistant', 'Noted'));
    // Seed lastProfile through a no-op settle on the same profile.
    await t.settle();
    t.tick(10 * 60 * 1000);

    // Act
    await t.settle();
    t.push(message('4', 'user', 'another turn'));
    await t.settle();

    // Assert
    expect(t.errors).toEqual([]);
    expect(t.complete).toHaveBeenCalledTimes(1);
    const calls = t.complete.mock.calls as unknown as [string, { input: string }][];
    expect(calls[0]![1].input).toContain('I like terse replies');
    expect(calls[0]![1].input).not.toContain('old');
    expect((await t.store.search('Work', 'terse'))[0]?.origin).toBe('extracted');
  });

  it('does not walk history while the same profile is cooling down', async () => {
    // Arrange
    const t = await setup();
    await t.settle();
    t.push(message('2', 'user', 'I like terse replies'));
    await t.settle();
    t.tick(10 * 60 * 1000);
    await t.settle();
    expect(t.complete).toHaveBeenCalledTimes(1);
    const walked = t.walks();

    // Act
    t.push(message('3', 'user', 'during cooldown'));
    await t.settle();
    await t.settle();

    // Assert
    expect(t.walks()).toBe(walked);
    t.tick(10 * 60 * 1000);
    await t.settle();
    expect(t.complete).toHaveBeenCalledTimes(2);
    const calls = t.complete.mock.calls as unknown as [string, { input: string }][];
    expect(calls[1]![1].input).toContain('during cooldown');
  });

  it('does nothing when automatic is off or no profile is selected', async () => {
    // Arrange
    const off = await setup({ automatic: false });
    const none = await setup();
    none.select({ generation: 1 });

    // Act
    await off.settle();
    await none.settle();

    // Assert
    expect(await off.store.readSource('Work', 's1')).toBeUndefined();
    expect(await none.store.readSource('Work', 's1')).toBeUndefined();
  });

  it('drops the result when the profile changed during the model call', async () => {
    // Arrange
    const t = await setup();
    await t.settle();
    await t.settle();
    t.push(message('2', 'user', 'prefers tabs'));
    t.tick(10 * 60 * 1000);
    t.complete.mockImplementationOnce(async () => {
      t.select({ profileName: 'Home', generation: 2 });
      return '{"title":"Tabs","body":"prefers tabs"}';
    });

    // Act
    await t.settle();

    // Assert
    expect(await t.store.search('Work', 'tabs')).toEqual([]);
    expect(await t.store.search('Home', 'tabs')).toEqual([]);
  });

  it('drops a commit when the memory was forgotten during the call', async () => {
    // Arrange
    const t = await setup();
    await t.settle();
    await t.settle();
    t.push(message('2', 'user', 'prefers tabs'));
    t.tick(10 * 60 * 1000);
    const seed = await t.store.write('Work', { title: 'Seed', body: 'seed body' });
    t.complete.mockImplementationOnce(async () => {
      await t.store.forget('Work', seed.id, seed.revision);
      return '{"title":"Tabs","body":"prefers tabs"}';
    });

    // Act
    await t.settle();

    // Assert
    expect(await t.store.search('Work', 'tabs')).toEqual([]);
  });

  it('reports a malformed model reply through onError instead of throwing', async () => {
    // Arrange
    const t = await setup({ reply: 'not json' });
    await t.settle();
    await t.settle();
    t.push(message('2', 'user', 'prefers tabs'));
    t.tick(10 * 60 * 1000);

    // Act
    await t.settle();

    // Assert
    expect(t.errors).toHaveLength(1);
  });

  it('aborts the model call when the profile changes during it', async () => {
    // Arrange
    const t = await setup();
    await t.settle();
    await t.settle();
    t.push(message('2', 'user', 'prefers tabs'));
    t.tick(10 * 60 * 1000);
    let signal: AbortSignal | undefined;
    t.complete.mockImplementationOnce((async (_model: string, request: { signal: AbortSignal }) => {
      signal = request.signal;
      t.select({ profileName: 'Home', generation: 2 });
      return '{"title":"Tabs","body":"prefers tabs"}';
    }) as never);

    // Act
    await t.settle();

    // Assert
    expect(signal?.aborted).toBe(true);
  });

  it('excludes published one-turn consult replies from later profile extraction', async () => {
    const t = await setup();
    await t.settle();
    await t.settle();
    const reply = message('2', 'assistant', 'consult sentinel');
    Object.assign(reply.message, { api: 'consult', provider: 'consult' });
    t.push(reply);
    t.tick(10 * 60 * 1000);
    await t.settle();
    expect(t.complete).not.toHaveBeenCalled();
    t.push(message('3', 'user', 'prefers tabs'));
    t.tick(10 * 60 * 1000);
    await t.settle();
    const calls = t.complete.mock.calls as unknown as [string, { input: string }][];
    expect(calls[0]?.[1].input).toContain('prefers tabs');
    expect(calls[0]?.[1].input).not.toContain('consult sentinel');
  });
  it('cannot use a temporary profile switch for a zero-write consult: both source cursors move', async () => {
    const t = await setup();
    await t.settle();
    t.tick(10 * 60 * 1000);
    t.select({ profileName: 'Reviewer', generation: 2 });
    t.push(marker('2', 'Reviewer'), message('3', 'user', 'Review this'), message('4', 'assistant', 'Reviewed'));
    await t.settle();
    t.select({ profileName: 'Work', generation: 3 });
    t.push(marker('5', 'Work'));
    await t.settle();

    expect(t.errors).toEqual([]);
    expect(t.complete).not.toHaveBeenCalled();
    for (const profile of ['Reviewer', 'Work']) {
      expect((await t.store.readSource(profile, 's1'))?.cursor).toBe('4');
    }
  });

  it('never sends turns that precede another profile identity marker', async () => {
    // Arrange
    const t = await setup();
    await t.settle();
    await t.settle();
    t.push(
      message('2', 'user', 'Home secret plans'),
      marker('3', 'Other'),
      marker('4', 'Work'),
      message('5', 'user', 'prefers tabs'),
    );
    t.tick(10 * 60 * 1000);

    // Act
    await t.settle();

    // Assert
    const calls = t.complete.mock.calls as unknown as [string, { input: string }][];
    expect(calls[0]?.[1].input).toContain('prefers tabs');
    expect(calls[0]?.[1].input).not.toContain('Home secret plans');
  });

  it('respects foreign identity boundaries across >50 same-profile markers and composite ids', async () => {
    const t = await setup();
    await t.settle();
    await t.settle();
    t.push(message('41:1', 'user', 'Foreign secret'), marker('42:0', 'Other'));
    for (let i = 0; i < 60; i += 1) {
      t.push(marker(`42:${i + 1}`, 'Work'));
    }
    t.push(message('43:1', 'user', 'prefers spaces'));
    t.tick(10 * 60 * 1000);

    await t.settle();

    const calls = t.complete.mock.calls as unknown as [string, { input: string }][];
    expect(calls[0]?.[1].input).toContain('prefers spaces');
    expect(calls[0]?.[1].input).not.toContain('Foreign secret');
  });
});
