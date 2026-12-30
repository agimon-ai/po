import { describe, expect, it, vi } from 'vitest';

import { createDictationStore } from '../src/extensions/workspaces/sessions/(frontend)/_lib/dictationStore';
import { VOICE_DICTATION_TYPE } from '../src/types/voiceDictation';

const frame = { id: 'one', seq: 1, registrationGeneration: 3, text: 'draft' };
function fixture() {
  const { mount, bindVoiceDictation: bind, voiceDictationChannel: channel } = createDictationStore();
  const ack = vi.fn(async () => {});
  const append = vi.fn();
  return { channel, mount, bind, ack, append };
}

describe('ephemeral dictation', () => {
  it('accepts only well-formed targeted frames', () => {
    const { channel } = fixture();
    expect(channel.channel).toBe(VOICE_DICTATION_TYPE);
    expect(channel.ephemeral).toBe(true);
    expect(channel.parse(frame)).toEqual(frame);
    expect(channel.parse(null)).toBeNull();
    expect(channel.parse({})).toBeNull();
    for (const input of [
      { id: '' },
      { id: 'x'.repeat(129) },
      { seq: 0 },
      { seq: 1.5 },
      { text: ' ' },
      { registrationGeneration: 0 },
      { registrationGeneration: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(channel.parse({ ...frame, ...input })).toBeNull();
    }
  });

  it('never replays frames received before connection or mount and negatively acknowledges unavailable composers', () => {
    const { channel, mount, bind, ack, append } = fixture();
    channel.apply('a', frame);
    bind('a', 3, ack);
    expect(ack).not.toHaveBeenCalled();
    channel.apply('a', frame);
    expect(ack).toHaveBeenCalledWith({ id: 'one', registrationGeneration: 3, delivered: false });
    channel.drop('a');
    const unmount = mount('a', append);
    channel.apply('a', frame);
    expect(append).not.toHaveBeenCalled();
    unmount();
    mount('a', () => {
      throw new Error('closed');
    });
    channel.apply('a', { ...frame, id: 'two', seq: 2 });
    expect(ack).toHaveBeenLastCalledWith({ id: 'two', registrationGeneration: 3, delivered: false });
  });

  it('fences stale generations, other sessions, duplicate deliveries and superseded cleanup', () => {
    const { channel, mount, bind, ack, append } = fixture();
    const release = bind('a', 2, ack);
    const unmount = mount('a', append);
    const nextAck = vi.fn(async () => {});
    const disconnect = bind('a', 3, nextAck);
    mount('a', append);
    release();
    unmount();
    channel.apply('b', frame);
    channel.apply('a', { ...frame, registrationGeneration: 2 });
    channel.apply('a', frame);
    channel.drop('a');
    channel.apply('a', frame);
    disconnect();
    channel.apply('a', { ...frame, seq: 2, id: 'two' });
    expect(ack).not.toHaveBeenCalled();
    expect(append.mock.calls).toEqual([['draft']]);
    expect(nextAck.mock.calls).toEqual([[{ id: 'one', registrationGeneration: 3, delivered: true }]]);
  });

  it('keeps the sequence fence on same-generation rebind even after an ambiguous ack', () => {
    const { channel, mount, bind, ack, append } = fixture();
    mount('a', append);
    bind('a', 3, async () => {
      throw new Error('offline');
    });
    channel.apply('a', frame);
    bind('a', 3, ack);
    channel.apply('a', frame);
    channel.apply('a', { ...frame, seq: 2, id: 'two', text: 'next' });
    expect(append.mock.calls).toEqual([['draft'], ['next']]);
    expect(ack).toHaveBeenCalledTimes(1);
  });
});
