import { afterEach, describe, expect, it } from 'vitest';

import {
  forgetLoopbackAddresses,
  loopbackFor,
  type LoopbackAddress,
  type LoopbackProbe,
} from '../../../src/services/loopbackAddress';
import type { RemoteTimer } from '../../../src/services/remoteJobs';

afterEach(() => {
  forgetLoopbackAddresses();
});

describe('loopbackFor', () => {
  it('falls back to IPv4 without a probe', async () => {
    expect(await loopbackFor(3000)).toBe('127.0.0.1');
  });

  it('prefers IPv4 and remembers the winning address per port', async () => {
    const probed: LoopbackAddress[] = [];
    const probe: LoopbackProbe = async (host) => {
      probed.push(host);
      return true;
    };

    expect(await loopbackFor(3001, probe)).toBe('127.0.0.1');
    expect(await loopbackFor(3001, probe)).toBe('127.0.0.1');
    expect(probed).toEqual(['127.0.0.1', '127.0.0.1']);
  });

  it('selects IPv6 when IPv4 refuses and probes the remembered IPv6 address first', async () => {
    const probed: LoopbackAddress[] = [];
    const probe: LoopbackProbe = async (host) => {
      probed.push(host);
      return host === '::1';
    };

    expect(await loopbackFor(3002, probe)).toBe('::1');
    expect(await loopbackFor(3002, probe)).toBe('::1');
    expect(probed).toEqual(['127.0.0.1', '::1', '::1']);
  });

  it('forgets a stale remembered address and falls back to IPv4 when neither answers', async () => {
    let answering: LoopbackAddress | undefined = '::1';
    const probed: LoopbackAddress[] = [];
    const probe: LoopbackProbe = async (host) => {
      probed.push(host);
      return host === answering;
    };

    expect(await loopbackFor(3003, probe)).toBe('::1');

    answering = undefined;
    probed.length = 0;
    expect(await loopbackFor(3003, probe)).toBe('127.0.0.1');
    expect(probed).toEqual(['::1', '127.0.0.1', '::1']);

    probed.length = 0;
    expect(await loopbackFor(3003, probe)).toBe('127.0.0.1');
    expect(probed).toEqual(['127.0.0.1', '::1']);
  });

  it('aborts and treats a hung probe as unreachable when the timer fires', async () => {
    let aborted = false;
    const probe: LoopbackProbe = async (_host, _port, signal) =>
      new Promise<boolean>((_resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
      });
    const immediateTimer: RemoteTimer = (callback) => {
      queueMicrotask(callback);
      return () => {};
    };

    expect(await loopbackFor(3004, probe, immediateTimer)).toBe('127.0.0.1');
    expect(aborted).toBe(true);
  });

  it('treats probe rejections as unreachable', async () => {
    const probe: LoopbackProbe = async (host) => {
      if (host === '127.0.0.1') throw new Error('ECONNREFUSED');
      return true;
    };

    expect(await loopbackFor(3005, probe)).toBe('::1');
  });
});
